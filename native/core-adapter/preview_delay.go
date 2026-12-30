package coreadapter

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	mhttp "github.com/metacubex/http"
	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/ca"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	"go.yaml.in/yaml/v3"
)

type previewDelayOptions struct {
	ChainSelections    map[string]string `json:"chainSelections,omitempty"`
	BatchAction        string            `json:"batchAction,omitempty"`
	BatchID            string            `json:"batchId,omitempty"`
	CustomOverride     string            `json:"customOverride,omitempty"`
	Config             string            `json:"config"`
	Name               string            `json:"name"`
	Revision           string            `json:"revision"`
	URL                string            `json:"url"`
	Timeout            int               `json:"timeout"`
	ExpectedInstanceID string            `json:"expectedInstanceId,omitempty"`
}

type previewConfigKey struct {
	config, override, settings [sha256.Size]byte
	dns                        string
}

type preparedPreviewConfig struct {
	key          previewConfigKey
	data         []byte
	raw          map[string]any
	nodes        map[string]previewNodeEntry
	invalidNodes bool
}

// 合成结果和名称索引只读。只允许显式批次内共享 DNS 应答，不能复用出站实例或连接。
type previewConfigMemo struct {
	mu         sync.Mutex
	value      *preparedPreviewConfig
	batches    map[string]*previewBatch
	batchEpoch atomic.Uint64
}

func (memo *previewConfigMemo) prepare(ctx context.Context, options previewDelayOptions, settingsJSON []byte, physicalDNS []string) (*preparedPreviewConfig, error) {
	key := previewConfigKey{
		config: sha256.Sum256([]byte(options.Config)), override: sha256.Sum256([]byte(options.CustomOverride)),
		settings: sha256.Sum256(settingsJSON), dns: strings.Join(physicalDNS, "\x00"),
	}
	memo.mu.Lock()
	defer memo.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if value := memo.value; value != nil && value.key == key {
		return value, nil
	}
	// 沿用纯 YAML 合成与校验，保留本地 DNS、hosts、平台物理 DNS 和自定义覆写顺序。
	var settings CoreSettings
	if err := json.Unmarshal(settingsJSON, &settings); err != nil {
		return nil, err
	}
	settings, err := settingsWithProfile(settings, options.CustomOverride)
	if err != nil {
		return nil, err
	}
	normalizer := &Engine{}
	data, _, err := normalizer.normalizeSettings(options.Config, "", false, 0, settings)
	if err != nil {
		return nil, err
	}
	raw, err := decodePreviewConfig(data)
	if err != nil {
		return nil, err
	}
	// 只对独立测速的私有副本展开。批次绑定物理网络快照，不访问进程全局解析器。
	if dns, ok := raw["dns"].(map[string]any); ok {
		// 停核预览默认使用系统 DNS，仅在本轮私有配置中补全引导地址。
		if dns["default-nameserver"] == nil {
			dns["default-nameserver"] = []any{"system"}
		}
		if err := overlaySystemDNS(dns, physicalDNS); err != nil {
			return nil, err
		}
	}
	// 取消后的工作不能在后来的批次中留下旧配置。
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	memo.value = &preparedPreviewConfig{key: key, data: data, raw: raw}
	memo.value.indexNodes()
	return memo.value, nil
}

// 独立测速只创建临时出站 adapter，不执行 ParseConfig/ApplyConfig，也不创建监听。
// 连接、取消和迟到校验均绑定本次请求，不借用停止后的全局节点表。
func (e *Engine) previewDelay(payload string) (any, error) {
	var options previewDelayOptions
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	switch options.BatchAction {
	case "prepare":
		if options.Name != "" || options.Config == "" || options.BatchID != "" {
			return nil, failure("INVALID_REQUEST", "请提供独立测速批次的完整配置", false)
		}
	case "release":
		if options.BatchID == "" {
			return nil, failure("INVALID_REQUEST", "请提供独立测速批次标识", false)
		}
		e.previewConfig.releaseBatch(options.BatchID)
		return map[string]bool{"released": true}, nil
	case "":
		if options.BatchID != "" && (options.Config != "" || options.CustomOverride != "") {
			return nil, failure("INVALID_REQUEST", "批次测速不能另行指定配置", false)
		}
	default:
		return nil, failure("INVALID_REQUEST", "不支持的独立测速批次操作", false)
	}
	return e.previewProbe(options, nil)
}

// 独立诊断和测速共用取消与生命周期校验，网络阶段均不获取引擎锁。
func (e *Engine) previewProbe(options previewDelayOptions, live *diagnosisRun) (any, error) {
	if (options.Name == "" && options.BatchAction != "prepare") || len(options.Name) > 1024 || strings.ContainsRune(options.Name, 0) {
		return nil, failure("INVALID_REQUEST", "请提供需要独立测速的节点名称", false)
	}
	e.mu.Lock()
	if e.dataDir == "" {
		e.mu.Unlock()
		return nil, failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	if options.ExpectedInstanceID != "" && options.ExpectedInstanceID != e.instanceID {
		e.mu.Unlock()
		return nil, failure("STALE_OPERATION", "测速内核已切换，请刷新节点列表", true)
	}
	if e.state != "stopped" {
		e.mu.Unlock()
		return nil, failure("PREVIEW_NOT_STOPPED", "独立测速仅用于已断开的状态，请刷新连接状态", true)
	}
	if live != nil {
		select {
		case e.offlineDiagnosisSlots <- struct{}{}:
			defer func() { <-e.offlineDiagnosisSlots }()
		default:
			e.mu.Unlock()
			return nil, failure("PREVIEW_BUSY", "独立诊断名额已满，请稍后重试", true)
		}
	}
	// JSON 副本隔离可变的 DNS/覆写映射；纯合成器使用该快照，不在网络期间持锁。
	e.readSystemDNSLocked(time.Now(), effectiveDNSListen(e.settings), false, false)
	settingsJSON, _ := json.Marshal(e.settings)
	physicalDNS := append([]string(nil), e.systemDNS...)
	options.URL, options.Timeout = e.settings.testParameters(options.URL, options.Timeout)
	// 预处理只绑定生命周期取消，不能把尚未拨号的 YAML 合成耗时算成节点网络失败。
	ctx, cancel := context.WithCancel(context.Background())
	e.previewSequence++
	requestID, epoch := e.previewSequence, e.previewEpoch
	batchEpoch := e.previewConfig.batchEpoch.Load()
	e.previewCancels[requestID] = cancel
	e.previewWorkers.Add(1)
	e.mu.Unlock()
	defer func() {
		cancel()
		e.mu.Lock()
		delete(e.previewCancels, requestID)
		e.mu.Unlock()
	}()
	value, err := e.runPreviewProbe(ctx, options, settingsJSON, physicalDNS, live)
	if err = e.previewError(epoch, batchEpoch, settingsJSON, physicalDNS, ctx, err, options.Name); err != nil {
		if id, ok := value.(string); ok && options.BatchAction == "prepare" {
			e.previewConfig.releaseBatch(id)
		}
		return nil, err
	}
	if options.BatchAction == "prepare" {
		return map[string]any{"batchId": value, "revision": options.Revision}, nil
	}
	if live != nil {
		return value, nil
	}
	return map[string]any{"name": options.Name, "delay": value, "revision": options.Revision, "url": options.URL}, nil
}

// 此函数独占临时 adapter，直至归还所有网络资源。期间不持有或获取引擎锁，
// 允许 start/stop 在持锁时取消并等待测速退出，再改动 Mihomo 的进程级配置。
func (e *Engine) runPreviewProbe(ctx context.Context, options previewDelayOptions, settingsJSON []byte, physicalDNS []string, live *diagnosisRun) (any, error) {
	defer e.previewWorkers.Done()
	if err := validateTestURL(options.URL); err != nil {
		return 0, err
	}
	var prepared *preparedPreviewConfig
	var dns *previewBatchDNS
	if options.BatchID != "" {
		batch, err := e.previewConfig.lookupBatch(options, settingsJSON, physicalDNS)
		if err != nil {
			return 0, err
		}
		prepared, dns = batch.config, &batch.dns
	} else {
		var err error
		prepared, err = e.previewConfig.prepare(ctx, options, settingsJSON, physicalDNS)
		if err != nil {
			return 0, err
		}
		if options.BatchAction == "prepare" {
			return e.previewConfig.openBatch(options, prepared)
		}
	}
	route, err := prepared.route(options.Name, dns, options.ChainSelections)
	if err != nil {
		return 0, err
	}
	node, network, lookup := route.entry, route.network, route.lookup
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	concurrent, _ := prepared.raw["tcp-concurrent"].(bool)
	if live != nil {
		return diagnosePreviewNode(ctx, options, prepared.data, route, concurrent, live)
	}
	unified, _ := prepared.raw["unified-delay"].(bool)
	// 两类协议共用一份网络预算。真实失败有时先报 socket 关闭，截止时统一返回超时。
	var test func(context.Context) (uint16, error)
	if kind := node["type"]; kind == "hysteria2" || kind == "tuic" {
		test = func(ctx context.Context) (uint16, error) {
			return previewQUICURLTest(ctx, route, options.URL, unified)
		}
	} else {
		d := &previewDialer{ctx: ctx, network: network, lookup: lookup, concurrent: concurrent, connections: map[*previewConn]struct{}{}}
		defer d.close()
		entry, err := parsePreviewTCPNode(node, d, lookup)
		if err != nil {
			return 0, failure("INVALID_CONFIG", "入口参数未通过 Mihomo 协议解析，请检查节点配置", false)
		}
		defer entry.Close()
		proxy, release, err := route.openExit(entry)
		if err != nil {
			// 不输出原始解析器错误，避免 UUID/密码等配置值进入日志或错误界面。
			return 0, failure("INVALID_CONFIG", "节点参数未通过 Mihomo 协议解析，请检查节点配置", false)
		}
		defer func() { d.close(); release() }()
		test = func(ctx context.Context) (uint16, error) {
			stopClose := context.AfterFunc(ctx, d.close)
			defer stopClose()
			return previewURLTest(ctx, proxy, options.URL, unified)
		}
	}
	// 只有全部纯配置/协议构造完成后才开始网络预算；父上下文仍可被 start/stop 取消。
	networkCtx, cancelNetwork := context.WithTimeout(ctx, time.Duration(options.Timeout)*time.Millisecond)
	defer cancelNetwork()
	delay, err := test(networkCtx)
	if err != nil && networkCtx.Err() != nil {
		return 0, networkCtx.Err()
	}
	return delay, err
}

// 停核与运行中的 TCP 节点共用协议级重试：即使 TCP 接通，若节点 TLS 或代理握手失败，
// 也在同一请求内换入口。交付给业务的连接和测试站的 HTTP 请求都不会重放。
func parsePreviewTCPNode(node map[string]any, wire C.Dialer, lookup previewLookup) (C.Proxy, error) {
	host, _ := node["server"].(string)
	host = entryDomainKey(host)
	if lookup == nil || host == "" {
		return adapter.ParseProxy(node, adapter.WithDialerForAPI(wire))
	}
	p, err := adapter.ParseProxy(node, adapter.WithDialerForAPI(&nodeRetryWire{Dialer: wire, host: host}))
	if err != nil {
		return nil, err
	}
	proxy := p.(*adapter.Proxy) // adapter.ParseProxy 将所有协议统一封装为 *adapter.Proxy。
	proxy.ProxyAdapter = &retryNodeAdapter{ProxyAdapter: proxy.Adapter(), host: host}
	return proxy, nil
}

// 运行和停核共用同一条测量路径。只测实收的 HEAD 响应，健康历史由运行节点另行提交。
func previewURLTest(ctx context.Context, proxy C.Proxy, address string, unified bool) (uint16, error) {
	metadata, err := metadataForURL(address)
	if err != nil {
		return 0, err
	}
	start := time.Now()
	connection, err := proxy.DialContext(ctx, metadata)
	if err != nil {
		return 0, err
	}
	defer connection.Close()
	tlsConfig, err := ca.GetTLSConfig(ca.Option{})
	if err != nil {
		return 0, err
	}
	transport := &mhttp.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return connection, nil }, TLSClientConfig: tlsConfig, MaxIdleConns: 100, IdleConnTimeout: 90 * time.Second, TLSHandshakeTimeout: 10 * time.Second, ExpectContinueTimeout: time.Second}
	defer transport.CloseIdleConnections()
	client := &mhttp.Client{Transport: transport, CheckRedirect: func(*mhttp.Request, []*mhttp.Request) error { return mhttp.ErrUseLastResponse }}
	request, err := mhttp.NewRequestWithContext(ctx, mhttp.MethodHead, address, nil)
	if err != nil {
		return 0, err
	}
	response, err := client.Do(request)
	if err != nil {
		return 0, err
	}
	elapsed := time.Since(start)
	_ = response.Body.Close()
	if unified && !response.Close {
		// 第二次请求只用于剔除握手开销。服务器可能不支持复用，失败或超时都不得
		// 抹掉首次实测值，也不能把第二次的等待时间算入首次请求。
		secondStart := time.Now()
		secondCtx, cancel := context.WithTimeout(ctx, max(500*time.Millisecond, elapsed*2))
		defer cancel()
		if response, err := client.Do(request.WithContext(secondCtx)); err == nil {
			elapsed = time.Since(secondStart)
			_ = response.Body.Close()
		}
	}
	value := elapsed.Milliseconds()
	if value < 1 {
		value = 1
	}
	return uint16(value), nil
}

// 生命周期开始时先取消请求并递增 epoch；即使连接失败后又回到 stopped，旧结果也无效。
func (e *Engine) cancelPreviewsLocked() {
	e.previewEpoch++
	for _, cancel := range e.previewCancels {
		cancel()
	}
	e.previewWorkers.Wait()
	// 生命周期锁阻止新请求进入。超时回收和界面释放仍可能并发到达。
	e.previewConfig.mu.Lock()
	defer e.previewConfig.mu.Unlock()
	e.previewConfig.clearBatchesLocked()
	e.previewConfig.value = nil
}

func (e *Engine) previewError(epoch, batchEpoch uint64, settingsJSON []byte, physicalDNS []string, ctx context.Context, err error, name string) error {
	e.mu.Lock()
	currentSettings, _ := json.Marshal(e.settings)
	// 在异步准备或探测期间网络可能切换又切回，最终地址相同也不能接受旧批次结果。
	stale := e.state != "stopped" || e.previewEpoch != epoch || batchEpoch != e.previewConfig.batchEpoch.Load() ||
		string(currentSettings) != string(settingsJSON) || !slices.Equal(e.systemDNS, physicalDNS)
	e.mu.Unlock()
	if stale || errors.Is(ctx.Err(), context.Canceled) {
		return failure("STALE_OPERATION", "连接状态或本地偏好已改变，已丢弃独立测速结果", true)
	}
	if api, ok := err.(*APIError); ok {
		return api
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) || err != nil && networkErrorKind(err) == "连接超时" {
		return failure("DELAY_TIMEOUT", "节点 "+name+" 独立测速超时", true)
	}
	if err != nil {
		return failure("DELAY_FAILED", fmt.Sprintf("节点 %s 独立测速失败（%s）：%s", name, networkErrorKind(err), redactLog(err.Error())), true)
	}
	return nil
}

func decodePreviewConfig(data []byte) (map[string]any, error) {
	var raw map[string]any
	if err := yaml.Unmarshal(data, &raw); err != nil {
		return nil, failure("INVALID_CONFIG", "独立测速配置不是有效 YAML", false)
	}
	return raw, nil
}

type previewNodeEntry struct {
	row                       map[string]any
	provider                  map[string]any
	providerName              string
	providerDialer            string
	duplicate, inlineOverride bool
}

// 配置内的静态节点和 inline 节点只遍历一次。重名和 override 仅阻止相关节点的探测。
func (config *preparedPreviewConfig) indexNodes() {
	items, _ := config.raw["proxies"].([]any)
	config.nodes = make(map[string]previewNodeEntry, len(items))
	add := func(items []any, source string, provider map[string]any) {
		dialer, valid := provider["dialer-proxy"].(string)
		override := nonemptyPreviewValue(provider["override"]) || (!valid && nonemptyPreviewValue(provider["dialer-proxy"]))
		for _, item := range items {
			node, ok := item.(map[string]any)
			if !ok {
				config.invalidNodes = true
				continue
			}
			name, ok := node["name"].(string)
			if !ok {
				continue
			}
			_, duplicate := config.nodes[name]
			config.nodes[name] = previewNodeEntry{
				row: node, duplicate: duplicate, provider: provider, providerName: source,
				providerDialer: dialer, inlineOverride: override,
			}
		}
	}
	add(items, "", nil)
	providers, _ := config.raw["proxy-providers"].(map[string]any)
	for source, value := range providers {
		provider, _ := value.(map[string]any)
		if provider["type"] != "inline" {
			continue
		}
		payload, _ := provider["payload"].([]any)
		add(payload, source, provider)
	}
}

func previewNodeFromConfig(raw map[string]any, name string) (map[string]any, string, previewLookup, error) {
	config := &preparedPreviewConfig{raw: raw}
	config.indexNodes()
	return config.node(name, nil)
}

// 仅审查本节点实际使用的依赖：literal-IP 入口的 TCP URLTest 不执行入口 DNS，
// 目标域名由节点协议传递给远端，完整订阅的 DNS 块不会被当成一概不支持。
func (config *preparedPreviewConfig) node(name string, batchDNS *previewBatchDNS) (map[string]any, string, previewLookup, error) {
	if config.invalidNodes {
		return nil, "", nil, failure("INVALID_CONFIG", "proxies 必须由节点对象组成", false)
	}
	item := config.nodes[name]
	if item.duplicate {
		return nil, "", nil, failure("INVALID_CONFIG", "独立测速不能使用重名节点", false)
	}
	raw, selected := config.raw, item.row
	unsupported := func(message string) (map[string]any, string, previewLookup, error) {
		return nil, "", nil, failure("PREVIEW_UNSUPPORTED", message+"；请连接后使用正常测速", false)
	}
	if selected == nil {
		if nonemptyPreviewValue(raw["proxy-providers"]) {
			return unsupported("该节点不在订阅静态节点中，独立测速不会下载或复用 provider")
		}
		return nil, "", nil, failure("NODE_NOT_FOUND", "该节点不在当前订阅的静态节点中", false)
	}
	if item.inlineOverride {
		return unsupported("该 inline provider 依赖节点 override，独立测速暂不能等价应用")
	}
	// Mihomo 节点解码器接受大小写和下划线别名。检查依赖前按相同规则规范化键名，
	// 避免遗漏 Dialer_Proxy 等别名指定的前置代理。
	var err error
	selected, err = canonicalPreviewMapping(selected)
	if err != nil {
		return nil, "", nil, err
	}
	// Mihomo 优先使用 provider 指定的前置代理，其次使用节点配置。
	// 停核测速和诊断遵循相同顺序，避免直接连接出口。
	if item.providerDialer != "" {
		selected["dialer-proxy"] = item.providerDialer
	}
	kind, _ := selected["type"].(string)
	switch kind {
	case "anytls", "vless", "vmess", "trojan", "http", "socks5", "ss", "ssr", "hysteria2", "tuic":
	default:
		return unsupported("该协议暂不支持无监听的独立测速")
	}
	if kind == "hysteria2" {
		if nonemptyPreviewValue(selected["ports"]) {
			return unsupported("独立测速暂不创建 Hysteria2 端口跳跃会话")
		}
		if realm, ok := selected["realm-opts"].(map[string]any); ok {
			realm, err = canonicalPreviewMapping(realm)
			if err != nil {
				return nil, "", nil, err
			}
			if nonemptyPreviewValue(realm["enable"]) {
				return unsupported("独立测速暂不创建 Hysteria2 Realm/STUN 会话")
			}
		}
	}
	for _, key := range []string{"interface-name", "routing-mark", "tfo", "mptcp", "plugin", "plugin-opts", "ech-opts", "shadow-tls-opts", "restls-opts", "jls-opts", "tlsmirror-opts", "mekya-opts", "mkcp-opts", "grpc-opts", "xhttp-opts", "certificate", "private-key"} {
		if nonemptyPreviewValue(selected[key]) {
			return unsupported("节点依赖 " + key + "，独立测速不能安全保留其连接语义")
		}
	}
	transport, _ := selected["network"].(string)
	if transport != "" && transport != "tcp" && transport != "ws" && !((kind == "hysteria2" || kind == "tuic") && (transport == "udp" || transport == "quic")) {
		return unsupported("该节点传输 " + transport + " 暂不支持独立测速")
	}
	if transport == "ws" && nonemptyPreviewValue(raw["global-ua"]) {
		return unsupported("WebSocket 依赖全局 User-Agent，独立测速暂不能等价覆盖")
	}
	if smux, ok := selected["smux"].(map[string]any); ok {
		canonical, err := canonicalPreviewMapping(smux)
		if err != nil {
			return nil, "", nil, err
		}
		if nonemptyPreviewValue(canonical["enabled"]) {
			return unsupported("独立测速暂不创建额外 smux 连接池")
		}
	}
	if nonemptyPreviewValue(raw["tls"]) {
		return unsupported("该配置依赖全局 TLS 证书设置")
	}
	server, ok := selected["server"].(string)
	if !ok || strings.TrimSpace(server) == "" || strings.ContainsAny(server, "\r\n\x00") {
		return nil, "", nil, failure("INVALID_CONFIG", "节点 server 无效", false)
	}
	port, ok := selected["port"].(int)
	if !ok || port < 1 || port > 65535 {
		return nil, "", nil, failure("INVALID_CONFIG", "节点 port 必须为 1～65535 的整数", false)
	}
	if nonemptyPreviewValue(raw["hosts"]) {
		return unsupported("该配置依赖 hosts 映射，独立测速暂不替换或绕过 hosts")
	}
	network := "tcp"
	if ipv6, exists := raw["ipv6"]; exists && ipv6 == false {
		network = "tcp4"
	}
	// API 注入拨号器的优先级高于 Base.DialOptions，因此必须在本地保留
	// 与 Mihomo DNSPrefer 相同的单栈及地址族优先语义。
	if value, exists := selected["ip-version"]; exists && value != "" {
		text, ok := value.(string)
		if !ok {
			return nil, "", nil, failure("INVALID_CONFIG", "节点 ip-version 必须为字符串", false)
		}
		switch strings.ToLower(text) {
		case "dual":
		case "ipv4":
			network = "tcp4"
		case "ipv6":
			if network == "tcp4" {
				return unsupported("当前配置关闭 IPv6，但节点要求仅 IPv6")
			}
			network = "tcp6"
		case "ipv4-prefer":
			if network != "tcp4" {
				network = "tcp4-prefer"
			}
		case "ipv6-prefer":
			if network != "tcp4" {
				network = "tcp6-prefer"
			}
		default:
			return nil, "", nil, failure("INVALID_CONFIG", "不支持的节点 ip-version", false)
		}
	}
	entryServer := server
	// 经上游拨号时，由前置适配器接收下一跳的域名或 IP。本机只解析物理入口。
	if nonemptyPreviewValue(selected["dialer-proxy"]) {
		return selected, network, nil, nil
	}
	if kind == "tuic" && nonemptyPreviewValue(selected["ip"]) {
		ip, ok := selected["ip"].(string)
		if !ok {
			return nil, "", nil, failure("INVALID_CONFIG", "TUIC ip 必须为字面 IP", false)
		}
		if _, err := netip.ParseAddr(ip); err != nil {
			return unsupported("独立测速暂不处理 TUIC ip 字段的额外域名解析")
		}
		entryServer = ip
	}
	if _, err := netip.ParseAddr(entryServer); err == nil {
		return selected, network, nil, nil
	}
	lookup, err := previewDNSLookup(raw)
	if err != nil {
		return nil, "", nil, err
	}
	// dns.ipv6 独立于全局 ipv6，默认不查询 AAAA 记录。
	// 直接指定 IPv6 地址的入口无需 DNS 解析，不受 dns.ipv6 限制。
	dns, _ := raw["dns"].(map[string]any)
	dnsIPv6, _ := dns["ipv6"].(bool)
	baseLookup := lookup
	lookup = func(ctx context.Context, family, host string) ([]netip.Addr, error) {
		// 诊断先读取完整应答，实际拨号仍应用订阅的地址族限制。
		if !dnsIPv6 && ctx.Value(previewDiagnosticDNSLookupKey{}) != true {
			if family == "ip6" {
				return nil, resolver.ErrIPv6Disabled
			}
			family = "ip4"
		}
		if staged, _ := ctx.Value(previewDiagnosisAnswersKey{}).(*previewDiagnosisAnswers); staged != nil && entryDomainKey(host) == staged.host {
			return staged.lookup(host, family)
		}
		if batchDNS != nil {
			ctx = context.WithValue(ctx, previewBatchDNSKey{}, batchDNS)
		}
		return baseLookup(ctx, family, host)
	}
	return selected, network, lookup, nil
}

func canonicalPreviewMapping(source map[string]any) (map[string]any, error) {
	result := make(map[string]any, len(source))
	for key, value := range source {
		key = strings.ToLower(strings.ReplaceAll(key, "_", "-"))
		if _, exists := result[key]; exists {
			return nil, failure("INVALID_CONFIG", "节点包含同一参数的多个别名，无法确定独立测速语义", false)
		}
		result[key] = value
	}
	return result, nil
}

func nonemptyPreviewValue(value any) bool {
	if value == nil {
		return false
	}
	v := reflect.ValueOf(value)
	switch v.Kind() {
	case reflect.Map, reflect.Slice, reflect.String:
		return v.Len() > 0
	default:
		return !v.IsZero()
	}
}

type previewLookup func(context.Context, string, string) ([]netip.Addr, error)

// 只允许节点协议拨出 TCP；没有 UDP 监听，也不继承旧核心的 DNS/interface/routing-mark。
// 登记每个底层连接，取消、超时或 adapter 关闭时主动释放，覆盖 AnyTLS 复用会话。
type previewDialer struct {
	ctx         context.Context
	network     string
	lookup      previewLookup
	concurrent  bool
	raceAll     bool
	mu          sync.Mutex
	closed      bool
	connections map[*previewConn]struct{}
	packets     map[*previewPacketConn]struct{}
	quicTarget  netip.AddrPort
	quicTrace   *previewUDPTrace
}

var _ C.Dialer = (*previewDialer)(nil)

func (d *previewDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, failure("PREVIEW_UNSUPPORTED", "独立测速不创建 UDP 或其他监听", false)
	}
	requestCtx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(d.ctx, cancel)
	defer stop()
	defer cancel()
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	var addresses []netip.Addr
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		addresses = []netip.Addr{ip}
	} else {
		if d.lookup == nil {
			return nil, failure("PREVIEW_UNSUPPORTED", "独立测速缺少节点入口解析器", false)
		}
		family := "ip"
		if d.network == "tcp4" {
			family = "ip4"
		} else if d.network == "tcp6" {
			family = "ip6"
		}
		trace, _ := requestCtx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace)
		var begin time.Time
		var record *diagnosisDialTrace
		staged, _ := requestCtx.Value(previewDiagnosisAnswersKey{}).(*previewDiagnosisAnswers)
		if trace != nil && (staged == nil || entryDomainKey(host) != staged.host) {
			begin = time.Now()
			record = trace.lookup(host, family, "独立诊断的节点入口解析器")
		}
		round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound)
		if round != nil && round.host == entryDomainKey(host) && round.previous != nil {
			addresses = round.previous
		} else {
			addresses, err = d.lookup(requestCtx, family, host)
		}
		record.endLookup(begin, family, addresses, err)
		if err != nil {
			return nil, err
		}
	}
	filtered := make([]netip.Addr, 0, len(addresses))
	for _, ip := range addresses {
		if (d.network == "tcp4" && !ip.Unmap().Is4()) || (d.network == "tcp6" && !ip.Is6()) {
			continue
		}
		filtered = append(filtered, ip)
	}
	addresses = filtered
	if round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound); round != nil {
		addresses = round.candidates(requestCtx, host, nil, addresses)
	}
	prefer := 0
	if d.network == "tcp4-prefer" {
		prefer = 4
	} else if d.network == "tcp6-prefer" {
		prefer = 6
	}
	// Android 的稳定 socket protect 回调仅保护本请求，不修改回调或任何全局拨号策略。
	native := &net.Dialer{Control: dialer.DefaultSocketHook}
	conn, err := dialPreviewAddresses(requestCtx, addresses, port, native.DialContext,
		previewTCPDialOptions{preferredFamily: prefer, concurrent: d.concurrent, raceAll: d.raceAll})
	if err != nil {
		return nil, err
	}
	if deadline, ok := requestCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	tracked := &previewConn{Conn: conn, owner: d}
	d.mu.Lock()
	if d.closed || d.ctx.Err() != nil {
		d.mu.Unlock()
		_ = conn.Close()
		return nil, context.Canceled
	}
	d.connections[tracked] = struct{}{}
	d.mu.Unlock()
	return tracked, nil
}

type previewTCPDialOptions struct {
	preferredFamily int
	concurrent      bool
	raceAll         bool
}

// 交错两族已解析的地址。开启并发时立即尝试多个候选，关闭时保留原有延时回退。
// 关闭并发时延时启动后备；开启并发时所有入口同时发起，未采用的连接必须关闭。
func dialPreviewAddresses(ctx context.Context, addresses []netip.Addr, port string, dial func(context.Context, string, string) (net.Conn, error), options previewTCPDialOptions) (net.Conn, error) {
	if len(addresses) == 0 {
		return nil, &net.DNSError{Err: "没有可用入口地址", IsNotFound: true}
	}
	if options.raceAll {
		// 独立诊断与在线诊断共用同一套逐 socket 竞速和回收逻辑，报告完成前
		// 得到每个已启动候选自己的结束回调，保留独立拨号的超时上限。
		return raceDiagnosisEntryTCP(ctx, addresses, port, func(work context.Context, network, address string) (net.Conn, error) {
			attempt, cancel := context.WithTimeout(work, 5*time.Second)
			defer cancel()
			return dial(attempt, network, address)
		})
	}
	prefer6 := addresses[0].Is6()
	explicitPreference := options.preferredFamily == 4 || options.preferredFamily == 6
	if explicitPreference {
		prefer6 = options.preferredFamily == 6
	}
	first, other := []netip.Addr{}, []netip.Addr{}
	for _, address := range addresses {
		if address.Is6() == prefer6 {
			first = append(first, address)
		} else {
			other = append(other, address)
		}
	}
	// 常规测速沿用 Mihomo 的双栈优先窗口。独立诊断按真实 TCP 成功顺序选用连接。
	preferredRemaining := 0
	concurrent := options.concurrent
	if concurrent && explicitPreference && len(other) > 0 {
		preferredRemaining = len(first)
	}
	ordered := make([]netip.Addr, 0, len(addresses))
	for len(first)+len(other) > 0 {
		if len(first) > 0 {
			ordered, first = append(ordered, first[0]), first[1:]
		}
		if len(other) > 0 {
			ordered, other = append(ordered, other[0]), other[1:]
		}
	}
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		conn      net.Conn
		err       error
		preferred bool
	}
	results := make(chan result)
	next, active := 0, 0
	launch := func() {
		ip := ordered[next]
		address := net.JoinHostPort(ip.String(), port)
		next++
		active++
		go func() {
			attempt, cancelAttempt := context.WithTimeout(work, 5*time.Second)
			defer cancelAttempt()
			conn, err := dial(attempt, "tcp", address)
			select {
			case results <- result{conn, err, ip.Is6() == prefer6}:
			case <-work.Done():
				if conn != nil {
					_ = conn.Close()
				}
			}
		}()
	}
	launch()
	const maxInFlight = 2
	if concurrent {
		for next < len(ordered) {
			launch()
		}
	}
	var fallback <-chan time.Time
	if !concurrent || preferredRemaining > 0 {
		delay := 250 * time.Millisecond
		if concurrent {
			delay = 300 * time.Millisecond
		}
		timer := time.NewTimer(delay)
		defer timer.Stop()
		fallback = timer.C
	}
	var fallbackConn net.Conn
	defer func() {
		if fallbackConn != nil {
			_ = fallbackConn.Close()
		}
	}()
	var lastError error
	for active > 0 {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-fallback:
			preferredRemaining = 0
			if !concurrent && active < maxInFlight && next < len(ordered) {
				launch()
			}
		case result := <-results:
			active--
			if result.preferred && preferredRemaining > 0 {
				preferredRemaining--
			}
			if result.err == nil {
				if result.preferred || preferredRemaining == 0 {
					return result.conn, nil
				}
				if fallbackConn == nil {
					fallbackConn = result.conn
					result.conn = nil
				}
			} else {
				lastError = result.err
			}
			if result.conn != nil {
				_ = result.conn.Close()
			}
			if (preferredRemaining > 0 || fallbackConn == nil) && next < len(ordered) {
				launch()
			}
		}
		if fallbackConn != nil && preferredRemaining == 0 {
			conn := fallbackConn
			fallbackConn = nil
			return conn, nil
		}
	}
	return nil, lastError
}

func (d *previewDialer) close() {
	d.mu.Lock()
	d.closed = true
	connections := make([]*previewConn, 0, len(d.connections))
	for conn := range d.connections {
		connections = append(connections, conn)
	}
	packets := make([]*previewPacketConn, 0, len(d.packets))
	for packet := range d.packets {
		packets = append(packets, packet)
	}
	d.mu.Unlock()
	for _, conn := range connections {
		_ = conn.Close()
	}
	for _, packet := range packets {
		_ = packet.Close()
	}
}

type previewConn struct {
	net.Conn
	owner *previewDialer
	once  sync.Once
	err   error
}

func (c *previewConn) Close() error {
	c.once.Do(func() {
		c.err = c.Conn.Close()
		c.owner.mu.Lock()
		delete(c.owner.connections, c)
		c.owner.mu.Unlock()
	})
	return c.err
}

var _ io.Closer = (*previewConn)(nil)
