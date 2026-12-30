package coreadapter

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	mhttp "github.com/metacubex/http"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
)

type DiagnosisStep struct {
	Events                  []DiagnosisEvent             `json:"events,omitempty"`
	ConnectionAttempts      []DiagnosisConnectionAttempt `json:"connectionAttempts,omitempty"`
	Resolution              *EntryResolution             `json:"resolution,omitempty"`
	EntryAddressUnavailable bool                         `json:"entryAddressUnavailable,omitempty"`
	Reference               *EntryDNSReference           `json:"reference,omitempty"`
	ID                      string                       `json:"id"`
	Status                  string                       `json:"status"`
	Message                 string                       `json:"message"`
	DelayMS                 *int64                       `json:"delayMs,omitempty"`
	Addresses               []string                     `json:"addresses,omitempty"`
	ActualAddress           string                       `json:"actualAddress,omitempty"`
	ObservedAddress         string                       `json:"observedAddress,omitempty"`
	// 仅由本次节点 TLS 握手的传输连接提供。空字符串表示该次握手的真实对端不可展示。
	HandshakeAddress *string  `json:"handshakeAddress,omitempty"`
	AddressWarning   string   `json:"addressWarning,omitempty"`
	StatusCode       int      `json:"statusCode,omitempty"`
	Upstreams        []string `json:"upstreams,omitempty"`
	Source           string   `json:"source,omitempty"`
	Cached           *bool    `json:"cached,omitempty"`
	PrimaryUpstreams []string `json:"primaryUpstreams,omitempty"`
	PrimaryError     string   `json:"primaryError,omitempty"`
}

// 一行对应一次可归属的入口拨号，或一条没有观察到拨号的 DNS 候选。
type DiagnosisConnectionAttempt struct {
	Address       string `json:"address"`
	Network       string `json:"network,omitempty"`
	Status        string `json:"status"`
	FirstResponse bool   `json:"firstResponse,omitempty"`
	DelayMS       *int64 `json:"delayMs,omitempty"`
	// 每个 socket 独立计时。被取消或超时的等待与已经完成的连接耗时分别展示。
	DelayUS *int64 `json:"delayUs,omitempty"`
	WaitUS  *int64 `json:"waitUs,omitempty"`
	Error   string `json:"error,omitempty"`
}

type NodeDiagnosis struct {
	RequestID  string          `json:"requestId,omitempty"`
	Name       string          `json:"name"`
	Type       string          `json:"type"`
	Status     string          `json:"status"`
	StartedAt  string          `json:"startedAt"`
	FinishedAt string          `json:"finishedAt,omitempty"`
	Steps      []DiagnosisStep `json:"steps"`
	Delay      *int64          `json:"delay,omitempty"`
	Error      string          `json:"error,omitempty"`
}

// 诊断使用当前配置的真实 Mihomo 协议，不调用 URLTest 改写节点健康度。
type nodeDiagnosisOptions struct {
	ChainSelections  map[string]string `json:"chainSelections,omitempty"`
	CustomOverride   string            `json:"customOverride,omitempty"`
	RequestID        string            `json:"requestId"`
	Config           string            `json:"config"`
	Revision         string            `json:"revision"`
	Name             string            `json:"name"`
	URL              string            `json:"url"`
	Timeout          int               `json:"timeout"`
	ExpectedRevision string            `json:"expectedRevision"`
}

func (e *Engine) nodeDiagnosis(payload string) (any, error) {
	var options nodeDiagnosisOptions
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	if options.Name == "" || len(options.Name) > 1024 {
		return nil, failure("INVALID_REQUEST", "请选择需要诊断的节点", false)
	}
	if options.RequestID != "" {
		return e.startDiagnostic(options)
	}
	return e.runNodeDiagnosis(options, nil)
}

func (e *Engine) runNodeDiagnosis(options nodeDiagnosisOptions, live *diagnosisRun) (NodeDiagnosis, error) {
	e.mu.Lock()
	if e.state != "running" {
		e.mu.Unlock()
		return NodeDiagnosis{}, failure("NOT_RUNNING", "请先连接后诊断", false)
	}
	if options.ExpectedRevision != "" && options.ExpectedRevision != e.revision {
		e.mu.Unlock()
		return NodeDiagnosis{}, failure("STALE_OPERATION", "当前配置已改变", true)
	}
	proxies, generation := allProxies(), e.generation
	proxy := proxies[options.Name]
	dnsOptions := diagnosisDNSOptions{ResolveAll: true, Config: cloneBytes(e.activeConfig), Owner: e, Reference: e.entryReferences.Load(), Scope: e.dnsScope.Load(), Live: live}
	options.URL, options.Timeout = e.settings.testParameters(options.URL, options.Timeout)
	e.mu.Unlock()
	if proxy == nil || isGroup(proxy.Type()) {
		return NodeDiagnosis{}, failure("NODE_NOT_FOUND", "请选择当前配置中的实际节点", false)
	}
	path, err := diagnosticPath(proxy, proxies)
	if err != nil {
		return NodeDiagnosis{}, err
	}
	// 同步调用和进度查询共用链式诊断，避免旧桥把出口域名交给本地 DNS。
	syncChain := live == nil && len(path) > 1
	if syncChain {
		live = &diagnosisRun{value: NodeDiagnosis{Name: options.Name, StartedAt: time.Now().UTC().Format(time.RFC3339Nano)}}
		dnsOptions.Live = live
	}
	if err := validateTestURL(options.URL); err != nil {
		return NodeDiagnosis{}, err
	}
	select {
	case e.onlineDiagnosisSlots <- struct{}{}:
		defer func() { <-e.onlineDiagnosisSlots }()
	default:
		return NodeDiagnosis{}, failure("DELAY_BUSY", "诊断名额已满，请稍后重试", true)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(options.Timeout)*time.Millisecond)
	defer cancel()
	var result NodeDiagnosis
	if live != nil {
		live.mu.Lock()
		live.scope = dnsOptions.Scope
		live.mu.Unlock()
		result = e.runOrderedNodeDiagnosis(ctx, path, options.URL, dnsOptions)
		if syncChain {
			live.complete(result, nil)
			live.mu.Lock()
			result = live.value
			live.mu.Unlock()
		}
	} else {
		result = diagnoseProxy(ctx, proxy, options.URL, dnsOptions)
	}
	e.mu.Lock()
	stale := e.state != "running" || e.generation != generation || allProxies()[options.Name] != proxy
	if !stale && len(path) > 1 {
		current, pathErr := diagnosticPath(proxy, allProxies())
		stale = pathErr != nil || !slices.Equal(current, path)
	}
	e.mu.Unlock()
	if stale {
		return NodeDiagnosis{}, failure("STALE_OPERATION", "诊断期间配置发生变化，已丢弃旧结果", true)
	}
	return result, nil
}

func (e *Engine) runOrderedNodeDiagnosis(ctx context.Context, path []C.Proxy, testURL string, options diagnosisDNSOptions) NodeDiagnosis {
	proxy := path[0]
	now := time.Now().UTC().Format(time.RFC3339Nano)
	result := NodeDiagnosis{Name: path[len(path)-1].Name(), Type: diagnosticPathType(path), Status: "error", StartedAt: now}
	live := options.Live
	live.setType(result.Type)
	original := func() NodeDiagnosis {
		return diagnoseProxy(ctx, &diagnosticChain{Proxy: proxy, hops: path, live: live}, testURL, options)
	}
	if len(path) > 1 && (isGroup(proxy.Type()) || isBuiltinProxy(proxy)) {
		return original()
	}
	host, _, err := net.SplitHostPort(proxy.Addr())
	if err != nil || host == "" {
		if proxy.Type() == C.Direct {
			return diagnoseProxy(ctx, proxy, testURL, options)
		}
		result.Error = "此节点未提供可独立解析的入口"
		live.record(DiagnosisStep{ID: "entry_dns", Status: "error", Message: result.Error})
		return result
	}

	resolving := DiagnosisStep{ID: "entry_dns", Status: "running", Message: "正在取得节点入口的完整 A 和 AAAA 结果"}
	if _, err := netip.ParseAddr(host); err != nil {
		resolving.Resolution = &EntryResolution{Domain: strings.TrimSuffix(host, "."), Source: "resolver", Addresses: []string{}}
	}
	live.record(resolving)
	step, ips := options.Scope.resolveDiagnosisEntry(ctx, e, host)
	live.record(step)
	if step.Status != "ok" || len(ips) == 0 {
		result.Error = step.Message
		return result
	}
	if e.dnsScope.Load() != options.Scope {
		result.Error = "诊断期间配置发生变化"
		return result
	}
	options.EntryDNS, options.EntryIPs = &step, ips

	// 到此 DNS 已完整回报。之后才创建本次诊断的协议实例，避免借用旧会话。
	var refresh *diagnosticEntryRefresh
	if step.Source == "resolver" && options.Scope.entry != nil {
		firstAt := time.Now()
		refresh = &diagnosticEntryRefresh{scope: options.Scope, resolve: func(retryCtx context.Context) []netip.Addr {
			first := entryDNSRoundEvents(1, step, firstAt)
			first = append(first, DiagnosisEvent{At: time.Now().UTC().Format(time.RFC3339Nano), Status: "running", Message: "第一轮可用入口已全部尝试，正在按同一节点 DNS 策略重新查询"})
			live.record(DiagnosisStep{ID: "entry_dns", Status: "running", Message: "正在重新解析节点入口", Events: first})
			next, newIPs := options.Scope.resolveDiagnosisEntry(retryCtx, e, host)
			next.Events = entryDNSRoundEvents(2, next, time.Now())
			live.record(next)
			// 最终摘要始终是最新一次应答。两轮的地址及其 DNS 来源分别保存在事件中。
			step = next
			step.Events = append(first, next.Events...)
			return newIPs
		}}
	}
	var via []map[string]any
	if len(path) > 1 {
		via = diagnosticMappings(options.Config, path)
		if len(via) == 0 {
			live.note("chain", "info", "沿用当前代理集合的完整链路，部分握手不可独立观测", nil)
			return original()
		}
	}
	probe, closeProbe, err := newOnlineDiagnosisProxy(proxy, options.Config, host, ips, live.record, refresh)
	if err != nil {
		result.Error = redactLog(err.Error())
		live.record(DiagnosisStep{ID: "entry_connect", Status: "error", Message: result.Error})
		return result
	}
	defer closeProbe()
	if len(via) > 0 {
		chain, closeChain, err := openDiagnosisChain(probe, via, path, live)
		if err != nil {
			result.Error = redactLog(err.Error())
			live.note("chain", "error", result.Error, nil)
			return result
		}
		defer closeChain()
		probe = chain
	}
	return diagnoseProxy(ctx, probe, testURL, options)
}

func diagnoseProxy(ctx context.Context, proxy C.Proxy, testURL string, dnsOptions ...diagnosisDNSOptions) (result NodeDiagnosis) {
	start := time.Now()
	result = NodeDiagnosis{Name: proxy.Name(), Type: proxy.Type().String(), Status: "error", StartedAt: start.UTC().Format(time.RFC3339Nano), Steps: []DiagnosisStep{
		{ID: "entry_dns", Status: "not_observable", Message: "该协议未公开可独立解析的入口地址"},
		{ID: "entry_connect", Status: "not_executed", Message: "尚未建立协议连接"},
		{ID: "node_tls", Status: "not_observable", Message: "协议实例未公开独立 TLS 握手事件；复用会话也可能不重新握手"},
		{ID: "authentication", Status: "not_observable", Message: "协议实例未公开独立鉴权确认事件"},
		{ID: "url_test", Status: "not_executed", Message: "尚未通过节点发出端到端请求"},
	}}

	streamKind := proxy.Type()
	if chain, ok := proxy.(*diagnosticChain); ok {
		exit := chain.hops[len(chain.hops)-1]
		result.Name, result.Type = exit.Name(), diagnosticPathType(chain.hops)
		streamKind = exit.Type()
	}
	tlsNeeded := protocolTLS(proxy.Type())
	if tlsNeeded == 0 {
		result.Steps[2] = DiagnosisStep{ID: "node_tls", Status: "not_applicable", Message: "该协议没有独立 TLS 层"}
	}
	if proxy.Type() == C.Direct {
		result.Steps[3] = DiagnosisStep{ID: "authentication", Status: "not_applicable", Message: "直连不需要节点鉴权"}
	}
	entryHost, entryPort, err := net.SplitHostPort(proxy.Addr())
	var plannedDNS *DiagnosisStep
	var plannedIPs []netip.Addr
	if len(dnsOptions) > 0 {
		plannedDNS, plannedIPs = dnsOptions[0].EntryDNS, dnsOptions[0].EntryIPs
	}
	// TUIC 的 Addr 已由官方适配器按显式 ip 优先计算；其 server 可能仅用于 TLS 名称。
	if plannedDNS == nil && len(dnsOptions) > 0 && proxy.Type() != C.Tuic {
		entryHost = originalDiagnosisServer(dnsOptions[0].Config, proxy.Name(), entryHost)
	}
	var owner *Engine
	var scope *dnsResolverScope
	var live *diagnosisRun
	preview := false
	if len(dnsOptions) > 0 {
		owner = dnsOptions[0].Owner
		live, preview = dnsOptions[0].Live, dnsOptions[0].Preview
		scope = dnsOptions[0].Scope
		if scope == nil && owner != nil {
			scope = owner.dnsScope.Load()
		}
	}
	entryKnown := err == nil && entryHost != ""
	var finishDNS func() ([]netip.Addr, DiagnosisStep)
	// 新版逐请求跟踪不从同域名的全局 DNS 窗口认领其他连接的查询。
	trackSystemFallback := !preview && scope != nil && scope.systemFallback
	if plannedDNS == nil && !preview && live == nil && !trackSystemFallback {
		finishDNS = observeDiagnosisDNS(entryHost, owner)
	}
	var complete *diagnosticResolution
	if plannedDNS == nil && entryKnown && len(dnsOptions) > 0 && dnsOptions[0].ResolveAll {
		complete = scope.beginDiagnosisQueries(ctx, owner, entryHost)
	}
	var peer net.Addr
	dialCtx := ctx
	var dialTrace *diagnosisDialTrace
	var report func(DiagnosisStep)
	if live != nil {
		live.setType(result.Type)
		report = live.record
	}
	if live != nil || trackSystemFallback {
		port := entryPort
		if proxy.ProxyInfo().DialerProxy != "" {
			port = ""
		}
		dialCtx, dialTrace = startDiagnosisDialTrace(ctx, entryHost, port, scope, report, plannedIPs...)
		defer func() { dialTrace.finish(&result, peer) }()
	}
	if live != nil && plannedDNS == nil {
		if ip, err := netip.ParseAddr(entryHost); err == nil && !entryMapped(ip, scope.hostMapper()) {
			live.record(DiagnosisStep{ID: "entry_dns", Status: "ok", Message: "配置直接指定入口 IP，无需解析", Addresses: []string{ip.String()}, Source: "literal"})
		} else if complete != nil && complete.source != "hosts" {
			live.record(DiagnosisStep{ID: "entry_dns", Status: "running", Message: "正在按节点 DNS 策略补查入口候选地址"})
		}
	}
	defer func() {
		var candidates []netip.Addr
		var step DiagnosisStep
		if plannedDNS != nil {
			step = *plannedDNS
		} else if finishDNS != nil {
			candidates, step = finishDNS()
		} else {
			step = result.Steps[0]
			step.Addresses = dialTrace.observedDNSAnswers()
		}
		if entryKnown {
			result.Steps[0] = step
		}
		mapper := scope.hostMapper()
		visible, families := visibleEntryAnswers(step.Addresses, mapper)
		if entryKnown {
			result.Steps[0].Addresses = visible
			result.Steps[0].AddressWarning = ""
			if len(families) > 0 && !hasEntryAddress(visible) {
				result.Steps[0].EntryAddressUnavailable = true
				result.Steps[0].Status = "not_observable"
				result.Steps[0].Message = "本次节点入口解析未取得可显示的入口 IP"
			}
		}
		if peer != nil {
			if observed := observedConnectionPeer(peer); observed != "" {
				addr, _ := netip.ParseAddrPort(observed)
				if entryMapped(addr.Addr(), mapper) {
					result.Steps[1].EntryAddressUnavailable = true
					if !hasEntryAddress(visible) {
						result.Steps[0].EntryAddressUnavailable = true
					}
					_, peerFamilies := visibleEntryAnswers([]string{addr.Addr().String()}, mapper)
					for _, kind := range peerFamilies {
						if !slices.Contains(families, kind) {
							families = append(families, kind)
						}
					}
				} else {
					result.Steps[1].ObservedAddress = observed
					result.Steps[1].ActualAddress = actualEntryAddress(peer, candidates, entryPort)
				}
			}
		}
		if complete != nil {
			extra, mapped := complete.finish(scope, owner, step.Addresses)
			result.Steps[0].Resolution = extra
			for _, kind := range mapped {
				if !slices.Contains(families, kind) {
					families = append(families, kind)
				}
			}
		}
		if plannedDNS == nil && entryKnown && len(dnsOptions) > 0 && (complete == nil || complete.source != "hosts") {
			dnsOptions[0].Reference.addDiagnosisFamilies(ctx, entryHost, &result.Steps[0], families)
		}
		dnsStep := &result.Steps[0]
		if _, ipErr := netip.ParseAddr(entryHost); entryKnown && ipErr != nil && dnsStep.Resolution == nil {
			dnsStep.Resolution = &EntryResolution{Domain: strings.TrimSuffix(entryHost, "."), Source: "resolver", Addresses: []string{}}
		}
		if (dnsStep.Resolution != nil && len(dnsStep.Resolution.Addresses) > 0 || dnsStep.Reference != nil && len(dnsStep.Reference.Addresses) > 0) && len(dnsStep.Addresses) == 0 {
			dnsStep.Status = "ok"
			dnsStep.EntryAddressUnavailable = false
			dnsStep.Message = "本次拨号未观测到可显示的入口地址，下列为该域名的候选地址"
		}
		if live != nil && complete != nil && complete.source != "hosts" && len(step.Addresses) == 0 {
			dnsStep.Status = "not_observable"
			dnsStep.Message = "本次拨号未观测到独立的入口 DNS 应答；补充查询结果见下方"
		}
		for i := range result.Steps {
			result.Steps[i].Message = visibleEntryText(result.Steps[i].Message, mapper)
		}
		result.Error = visibleEntryText(result.Error, mapper)
	}()
	metadata, err := metadataForURL(testURL)
	if err != nil {
		result.Error = err.Error()
		result.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
		return result
	}
	dialStart := time.Now()
	conn, err := proxy.DialContext(dialCtx, metadata)
	dialMS := time.Since(dialStart).Milliseconds()
	if err != nil {
		result.Error = redactLog(err.Error())
		classifyNodeDialFailure(&result, err, tlsNeeded)
		if live != nil {
			var dnsErr *net.DNSError
			switch {
			case live.hasStatus("chain", "error") && live.hasStatus("entry_connect", "ok"):
				// 物理入口已经连通，后续仍可能在下一跳的 TLS、鉴权或协议协商失败。
			case live.hasStatus("node_tls", "error"), live.hasStatus("authentication", "error"), live.hasStatus("protocol", "error"):
				// 实际握手已经给出故障位置，外层超时不能再被归到后续协议步骤。
			case plannedDNS == nil && errors.As(err, &dnsErr):
				live.note("entry_dns", "error", "拨号解析失败："+result.Error, nil)
			case result.Steps[2].Status == "error":
				if quicPeer := observedQUICHandshakePeer(proxy, false); quicPeer != "" {
					live.noteNodeTLS("error", result.Steps[2].Message, quicPeer)
				} else {
					live.note("node_tls", "error", result.Steps[2].Message, nil)
				}
			case result.Steps[3].Status == "error":
				live.note("authentication", "error", result.Steps[3].Message, nil)
			case result.Steps[1].Status == "error":
				live.note("entry_connect", "error", result.Steps[1].Message, nil)
			case live.hasStatus("entry_dns", "error"), live.hasStatus("entry_connect", "error"):
				// 保留解析器或套接字已经报告的错误和尝试地址。
			default:
				live.note("protocol", "error", "协议建连返回错误："+result.Error, nil)
			}
		}
		result.Steps[1].DelayMS = &dialMS
		result.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
		return result
	}
	defer conn.Close()
	peer = conn.RemoteAddr()
	if dialTrace != nil {
		dialTrace.confirmStream(conn)
	}
	result.Steps[1] = DiagnosisStep{ID: "entry_connect", Status: "ok", Message: "真实 Mihomo 协议已返回可用流；耗时包含协议建连，不能单独等同 TCP 握手时间", DelayMS: &dialMS}
	// RemoteAddr 对多路复用/QUIC 可能是虚拟目标。匹配 DNS 候选也不能证明
	// 保留网段对端是物理入口：另一层 TUN 可同时接管 DNS 与节点连接。
	if isQUICProtocol(proxy.Type()) {
		result.Steps[1].Message = "真实 Mihomo UDP/QUIC 协议已返回数据流；此协议没有 TCP 入口握手"
	}
	var stream net.Conn = conn
	requestCtx := ctx
	if live != nil {
		// 部分 SOCKS5 适配器即使读到了非零 REP 也会返回流。
		// 收到明确拒绝后结束诊断，保留原始应答码。
		if rejected := live.protocolRejection(); rejected != "" {
			result.Error = rejected
			result.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
			return result
		}
		if quicPeer := observedQUICHandshakePeer(proxy, true); quicPeer != "" {
			// TUIC 可以提前打开流，尚不能单凭此时的 UDP 往返确认 TLS 已完成。
			live.noteNodeTLS("running", "新建 QUIC 会话已与该对端交换数据报，正在等待加密流的应答", quicPeer)
		}
		stream = observeNodeProtocolConn(dialCtx, streamKind, conn, live.record)
		if streamKind != C.Direct && !live.hasStatus("protocol", "ok") && !live.hasStatus("protocol", "running") && !live.hasStatus("protocol", "error") {
			live.note("protocol", "ok", streamKind.String()+" 已返回节点流", nil)
		}
		requestCtx = live.requestContext(ctx)
	}
	response, err := requestThroughConn(requestCtx, stream, testURL, mhttp.MethodHead)
	if err != nil {
		result.Error = redactLog(err.Error())
		result.Steps[4] = DiagnosisStep{ID: "url_test", Status: "error", Message: "节点流上的端到端请求失败（包含目标站点 TLS）：" + result.Error}
		if live != nil && !live.hasStatus("target_tls", "error") && !live.hasStatus("authentication", "error") && !live.hasStatus("protocol", "error") {
			live.note("url_test", "error", "未取得测试站点的 HTTP 响应："+result.Error, nil)
		}
	} else {
		if live != nil {
			if quicPeer := observedQUICHandshakePeer(proxy, true); quicPeer != "" {
				live.noteNodeTLS("ok", "已在本次新建的 QUIC 会话上收到测试应答，TLS 1.3 握手已完成", quicPeer)
			}
		}
		_ = response.Body.Close()
		ms := time.Since(dialStart).Milliseconds()
		if ms < 1 {
			ms = 1
		}
		result.Status = "success"
		result.Delay = &ms
		result.Steps[4] = DiagnosisStep{ID: "url_test", Status: "ok", Message: "通过实际节点收到目标 HTTP 响应；未修改节点健康历史", DelayMS: &ms, StatusCode: response.StatusCode}
		if live != nil {
			message := fmt.Sprintf("已收到 HTTP %d，端到端耗时 %d ms", response.StatusCode, ms)
			live.record(DiagnosisStep{ID: "url_test", Status: "ok", Message: message, StatusCode: response.StatusCode, Events: []DiagnosisEvent{{At: time.Now().UTC().Format(time.RFC3339Nano), Status: "ok", Message: message}}})
		}
		if tlsNeeded > 0 {
			result.Steps[2] = DiagnosisStep{ID: "node_tls", Status: "proven_by_request", Message: "端到端请求证明实际协议链路可用；可能复用已有 TLS 会话，无独立握手耗时"}
		}
		if proxy.Type() != C.Direct {
			result.Steps[3] = DiagnosisStep{ID: "authentication", Status: "proven_by_request", Message: "端到端请求证明当前节点协议可用；未单独观测服务器鉴权报文"}
		}
	}
	result.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return result
}

func metadataForURL(raw string) (*C.Metadata, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	m := &C.Metadata{NetWork: C.TCP}
	if err := m.SetRemoteAddress(net.JoinHostPort(u.Hostname(), port)); err != nil {
		return nil, err
	}
	return m, nil
}

func requestThroughConn(ctx context.Context, conn net.Conn, address, method string) (*mhttp.Response, error) {
	return requestThroughConnWithUserAgent(ctx, conn, address, method, "")
}

func requestThroughConnWithUserAgent(ctx context.Context, conn net.Conn, address, method, userAgent string) (*mhttp.Response, error) {
	tlsConfig, err := ca.GetTLSConfig(ca.Option{})
	if err != nil {
		return nil, err
	}
	transport := &mhttp.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return conn, nil }, TLSClientConfig: tlsConfig, DisableKeepAlives: true, MaxConnsPerHost: 1}
	// 只对诊断目标站协商 HTTP/2 和 HTTP/1.1，其他探测及业务请求保持已有传输设置。
	transport.ForceAttemptHTTP2, _ = ctx.Value(diagnosisTargetTLSKey{}).(bool)
	client := &mhttp.Client{Transport: transport, CheckRedirect: func(*mhttp.Request, []*mhttp.Request) error { return mhttp.ErrUseLastResponse }}
	req, err := mhttp.NewRequestWithContext(ctx, method, address, nil)
	if err != nil {
		return nil, err
	}
	if userAgent != "" {
		req.Header.Set("User-Agent", userAgent)
	}
	response, err := client.Do(req)
	if err != nil {
		transport.CloseIdleConnections()
		return nil, err
	}
	return response, nil
}

func actualEntryAddress(address net.Addr, candidates []netip.Addr, port string) string {
	matched := matchingEntryAddress(address, candidates, port)
	if host, _, err := net.SplitHostPort(matched); err == nil && dnsAddressWarning([]string{host}) != "" {
		return ""
	}
	return matched
}

// 只接受连接返回的 IP:port，不补解析域名、不参考 DNS 候选，也不主动拨号。
func observedConnectionPeer(address net.Addr) string {
	if address == nil {
		return ""
	}
	peer, err := netip.ParseAddrPort(address.String())
	if err != nil || !peer.IsValid() || peer.Port() == 0 {
		return ""
	}
	return peer.String()
}

func matchingEntryAddress(address net.Addr, candidates []netip.Addr, port string) string {
	if address == nil {
		return ""
	}
	host, actualPort, err := net.SplitHostPort(address.String())
	if err != nil || actualPort != port {
		return ""
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return ""
	}
	for _, candidate := range candidates {
		if candidate.Unmap() == ip.Unmap() {
			return address.String()
		}
	}
	return ""
}

func protocolTLS(kind C.AdapterType) int {
	switch kind {
	case C.AnyTLS, C.Trojan, C.Hysteria, C.Hysteria2, C.Tuic, C.Masque, C.ShadowQuic, C.TrustTunnel:
		return 1
	case C.Vmess, C.Vless, C.Http, C.Socks5:
		return -1 // 订阅可选择 TLS，公开实例没有可靠开关。
	default:
		return 0
	}
}

func isQUICProtocol(kind C.AdapterType) bool {
	return kind == C.Hysteria || kind == C.Hysteria2 || kind == C.Tuic || kind == C.Masque || kind == C.ShadowQuic
}

func classifyNodeDialFailure(result *NodeDiagnosis, err error, tlsNeeded int) {
	message := redactLog(err.Error())
	lower := strings.ToLower(err.Error())
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	var authority x509.UnknownAuthorityError
	// 只匹配明确的内核错误，入口域名、端口和证书主题也可能包含 certificate 或 unauthorized。
	tlsError := errors.As(err, &hostname) || errors.As(err, &invalid) || errors.As(err, &authority) ||
		strings.HasPrefix(lower, "tls: ") || strings.Contains(lower, ": tls: ") || strings.HasPrefix(lower, "x509: ") ||
		strings.Contains(lower, ": x509: ") || strings.Contains(lower, "certificate fingerprints do not match")
	// Mihomo HTTP CONNECT 将 407 映射为 HTTP need auth，SOCKS5 也有独立的拒绝凭据错误。
	authError := false
	for _, reason := range []string{"authentication failed", "auth failed", "invalid password", "authentication required", "unauthorized", "status code: 407", "http need auth", "socks need auth", "rejected username/password"} {
		if lower == reason || strings.HasSuffix(lower, ": "+reason) || strings.HasPrefix(lower, reason+": ") {
			authError = true
			break
		}
	}
	result.Steps[1] = DiagnosisStep{ID: "entry_connect", Status: "not_observable", Message: "实际协议建连失败，不能从该错误独立确定 TCP 阶段：" + message}
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "dial" {
		result.Steps[1].Status = "error"
		result.Steps[1].Message = "实际底层拨号失败：" + message
		if tlsNeeded != 0 {
			result.Steps[2] = DiagnosisStep{ID: "node_tls", Status: "not_executed", Message: "底层拨号失败，未执行节点 TLS 握手"}
		}
		result.Steps[3] = DiagnosisStep{ID: "authentication", Status: "not_executed", Message: "底层拨号失败，未执行节点鉴权"}
		return
	}
	if tlsError {
		result.Steps[1].Status = "proven_by_request"
		result.Steps[1].Message = "实际协议已进入 TLS 握手，底层传输已建立"
		result.Steps[2] = DiagnosisStep{ID: "node_tls", Status: "error", Message: "节点 TLS 握手失败：" + message}
	}
	if authError {
		result.Steps[3] = DiagnosisStep{ID: "authentication", Status: "error", Message: "节点明确返回鉴权失败：" + message}
		if lower == "http need auth" {
			result.Steps[3].Message = "HTTP 代理返回 407，要求提供有效凭据"
		}
		if tlsNeeded == 1 && !tlsError {
			result.Steps[2] = DiagnosisStep{ID: "node_tls", Status: "proven_by_request", Message: "鉴权错误表明协议已进入加密会话，但没有独立握手耗时"}
		}
	}
	if isQUICProtocolName(result.Type) && result.Steps[1].Status == "not_observable" {
		result.Steps[1].Message = "实际 UDP/QUIC 协议建连失败（无 TCP 阶段）：" + message
	}
}

func isQUICProtocolName(name string) bool {
	return strings.Contains(strings.ToLower(name), "hysteria") || strings.EqualFold(name, "tuic") || strings.EqualFold(name, "masque") || strings.EqualFold(name, "shadowquic")
}

// 限制出口查询服务的响应大小，防止内存占用无上限增长。
func readBoundedBody(body io.ReadCloser) ([]byte, error) {
	defer body.Close()
	data, err := io.ReadAll(io.LimitReader(body, 4097))
	if err != nil {
		return nil, err
	}
	if len(data) > 4096 {
		return nil, fmt.Errorf("响应超过4KiB")
	}
	return data, nil
}
