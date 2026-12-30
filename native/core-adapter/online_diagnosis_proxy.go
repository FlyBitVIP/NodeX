package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/http/httptrace"
	"net/netip"
	"strings"
	"sync"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/dialer"
	C "github.com/metacubex/mihomo/constant"
	"go.yaml.in/yaml/v3"
)

// 独立实例只用于诊断。密码、SNI、证书校验、传输等仍由正式配置和 Mihomo 适配器处理，
// 仅将实际新建 TCP 连接的入口 DNS 换成第一步已经取得的地址，防止二次解析或会话复用。
func newOnlineDiagnosisProxy(proxy C.Proxy, config []byte, entryHost string, candidates []netip.Addr, emit func(DiagnosisStep), refresh *diagnosticEntryRefresh) (C.Proxy, func(), error) {
	fallback := func(reason string) (C.Proxy, func(), error) {
		protocolEmitter(emit).event("entry_connect", "info", reason)
		return proxy, func() {}, nil
	}
	switch proxy.Type() {
	case C.AnyTLS, C.Vless, C.Vmess, C.Trojan, C.Http, C.Socks5, C.Shadowsocks, C.ShadowsocksR, C.Snell, C.Ssh, C.Hysteria2, C.Tuic:
	default:
		return fallback("该协议使用内核原有拨号方式，仅展示可观测的实际连接结果")
	}
	info := proxy.ProxyInfo()
	if info.DialerProxy != "" {
		return fallback("该节点由链式上级代理拨号，仅展示可观测的实际连接结果")
	}
	if info.ProviderName != "" {
		return fallback("该节点由代理集合管理，使用其当前实例，仅展示可观测的实际连接结果")
	}
	opts, ok := proxy.Adapter().(interface{ DialOptions() []dialer.Option })
	if !ok {
		return fallback("协议实例未公开独立拨号选项，仅展示可观测的实际连接结果")
	}
	var applied struct {
		IPv6    bool             `yaml:"ipv6"`
		Proxies []map[string]any `yaml:"proxies"`
	}
	applied.IPv6 = true // 与 Mihomo 的最终配置默认值相同。
	if len(config) == 0 || yaml.Unmarshal(config, &applied) != nil {
		return fallback("无法取得该节点的完整配置，使用内核当前实例")
	}
	for _, node := range applied.Proxies {
		mapping, err := canonicalPreviewMapping(node)
		if err != nil || mapping["name"] != proxy.Name() {
			continue
		}
		if nonemptyPreviewValue(mapping["dialer-proxy"]) {
			return fallback("该节点由链式上级代理拨号，仅展示可观测的实际连接结果")
		}
		if proxy.Type() == C.Hysteria2 || proxy.Type() == C.Tuic {
			if nonemptyPreviewValue(mapping["realm-opts"]) || nonemptyPreviewValue(mapping["ports"]) {
				return fallback("该 QUIC 节点使用中继或端口跳跃，仅展示当前实例可观测的结果")
			}
			// 专用实例沿用原节点的完整 TLS、混淆和网卡/路由配置，只在 UDP 边界观察实际对端。
			wire := &diagnosisQUICDialer{Dialer: dialer.NewDialer(opts.DialOptions()...)}
			fresh, err := adapter.ParseProxy(mapping, adapter.WithDialerForAPI(wire))
			if err != nil {
				wire.close()
				return nil, func() {}, failure("INVALID_CONFIG", "无法用完整配置建立独立 QUIC 诊断实例", false)
			}
			closeProbe := func() {
				defer wire.close()
				_ = fresh.Close()
			}
			if fresh.Type() != proxy.Type() || fresh.Addr() != proxy.Addr() || fresh.Name() != proxy.Name() {
				closeProbe()
				return fallback("诊断副本的入口与当前节点不一致，使用内核当前实例")
			}
			return &onlineDiagnosticQUICProxy{fresh, wire}, closeProbe, nil
		}
		if proxy.Type() == C.AnyTLS {
			// 只调整本次诊断专用实例，避免其建立空闲连接或复用此前的会话。
			mapping["disable-reuse"] = true
			mapping["min-idle-session"] = 0
		}
		ipVersion, _ := mapping["ip-version"].(string)
		var preference C.DNSPrefer
		_ = preference.UnmarshalText([]byte(ipVersion))
		// Mihomo 开启 TFO 时会延迟到首次写入握手数据才建立连接。
		// 入口诊断使用普通 TCP，在发送协议数据前选出最先建连的地址。
		dialOptions := append(opts.DialOptions(), dialer.WithTFO(false))
		if info.TFO {
			protocolEmitter(emit).event("entry_connect", "info", "本次入口诊断使用普通 TCP，比对实际建连耗时后再发送握手数据")
		}
		var wire C.Dialer = &onlineDiagnosisDialer{
			Dialer: dialer.NewDialer(dialOptions...), host: entryDomainKey(entryHost),
			ipv6: applied.IPv6, preference: preference, candidates: candidates, refresh: refresh,
		}
		finish := func(error) {}
		if supportsDiagnosticWire(mapping) {
			wire, finish = wrapDiagnosisDialer(mapping, wire, emit)
		}
		wire = &nodeRetryWire{Dialer: wire, host: entryDomainKey(entryHost)}
		fresh, err := adapter.ParseProxy(mapping, adapter.WithDialerForAPI(wire))
		if err != nil {
			return nil, func() {}, failure("INVALID_CONFIG", "无法用完整配置建立独立节点诊断实例", false)
		}
		if fresh.Type() != proxy.Type() || fresh.Addr() != proxy.Addr() || fresh.Name() != proxy.Name() {
			_ = fresh.Close()
			return fallback("诊断副本的入口与当前节点不一致，使用内核当前实例")
		}
		_, literalErr := netip.ParseAddr(entryHost)
		if proxy, ok := fresh.(*adapter.Proxy); ok && literalErr != nil {
			proxy.ProxyAdapter = &retryNodeAdapter{ProxyAdapter: proxy.Adapter(), host: entryDomainKey(entryHost), opts: opts.DialOptions()}
		}
		return &tlsDiagnosticProxy{Proxy: fresh, finish: finish}, func() { _ = fresh.Close() }, nil
	}
	return fallback("当前节点不在静态配置中，使用内核当前实例")
}

type onlineDiagnosisDialer struct {
	C.Dialer
	refresh    *diagnosticEntryRefresh
	host       string
	ipv6       bool
	preference C.DNSPrefer
	candidates []netip.Addr
}

type diagnosticEntryRefresh struct {
	scope   *dnsResolverScope
	resolve func(context.Context) []netip.Addr
	once    sync.Once
	ips     []netip.Addr
}

func (d *onlineDiagnosisDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil || entryDomainKey(host) != d.host || !strings.HasPrefix(network, "tcp") {
		return d.Dialer.DialContext(ctx, network, address)
	}
	var scope *dnsResolverScope
	ips := d.candidates
	round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound)
	if d.refresh != nil {
		scope = d.refresh.scope
		if round != nil && round.refreshed {
			d.refresh.once.Do(func() { d.refresh.ips = d.refresh.resolve(ctx) })
			ips = d.refresh.ips
			if trace, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace); trace != nil {
				trace.mu.Lock()
				for _, ip := range ips {
					trace.allowed[ip.Unmap()] = true
				}
				trace.mu.Unlock()
			}
		}
	}
	var eligible []netip.Addr
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.IsValid() || ip.Is6() && (!d.ipv6 || network == "tcp4" || d.preference == C.IPv4Only) ||
			ip.Is4() && (network == "tcp6" || d.preference == C.IPv6Only) {
			continue
		}
		eligible = append(eligible, ip)
	}
	if len(eligible) == 0 {
		return nil, &net.DNSError{Err: "解析结果中没有符合当前地址族配置的入口 IP", Name: host, IsNotFound: true}
	}
	if round != nil {
		eligible = round.candidates(ctx, host, scope, eligible)
	}
	return raceDiagnosisEntryTCP(ctx, eligible, port, d.Dialer.DialContext)
}

// 所有候选都以数字 IP 进入各端诊断实际使用的拨号器，保留接口、路由标记及系统保护。
// 所有候选启动后，首个完成 TCP 建连的 socket 用于协议握手，其余拨号取消。
func raceDiagnosisEntryTCP(ctx context.Context, addresses []netip.Addr, port string, dial func(context.Context, string, string) (net.Conn, error)) (net.Conn, error) {
	type result struct {
		ip   netip.Addr
		conn net.Conn
		err  error
	}
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	start := make(chan struct{})
	started := make(chan struct{}, len(addresses))
	firstResponse := make(chan netip.Addr, 1)
	results := make(chan result, len(addresses))
	trace, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace)
	var first sync.Once
	for _, ip := range addresses {
		go func() {
			<-start
			network := "tcp4"
			if ip.Is6() {
				network = "tcp6"
			}
			var ready sync.Once
			markStarted := func() { ready.Do(func() { started <- struct{}{} }) }
			markResponse := func() {
				first.Do(func() {
					firstResponse <- ip
				})
			}
			endpoint := net.JoinHostPort(ip.String(), port)
			attempt := httptrace.WithClientTrace(work, &httptrace.ClientTrace{
				ConnectStart: func(string, string) { markStarted() },
				ConnectDone: func(_, _ string, err error) {
					if err == nil {
						markResponse()
					}
				},
			})
			conn, err := dial(attempt, network, endpoint)
			// 接口绑定等检查可以在创建 socket 前失败，也允许其余候选继续。
			markStarted()
			if err == nil && conn != nil {
				markResponse()
			}
			results <- result{ip: ip, conn: conn, err: err}
		}()
	}
	close(start)
	for range addresses {
		<-started
	}
	var selected netip.Addr
	var winner net.Conn
	var failures []error
	for range addresses {
		row := <-results
		if row.err == nil && row.conn != nil && winner == nil {
			if !selected.IsValid() {
				selected = <-firstResponse
				// 完成回调只记首个成功候选，汇总时再写入报告，避免在 socket
				// 的 ConnectDone 采样前等待诊断记录锁。
				if trace != nil {
					trace.recordRaceResponse(net.JoinHostPort(selected.String(), port))
				}
			}
			if row.ip == selected {
				winner = row.conn
				if trace != nil {
					trace.confirmPeer(winner.RemoteAddr())
				}
				cancel()
				continue
			}
		}
		if row.conn != nil {
			_ = row.conn.Close()
		}
		if row.err != nil {
			failures = append(failures, row.err)
		}
	}
	if winner != nil {
		return winner, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if len(failures) == 0 {
		return nil, errors.New("没有候选入口返回 TCP 连接")
	}
	return nil, errors.Join(failures...)
}
