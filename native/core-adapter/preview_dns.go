package coreadapter

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

type previewDNSEndpoint struct {
	network string
	address string
	name    string
}

func (endpoint previewDNSEndpoint) label() string {
	switch endpoint.network {
	case "system":
		return "system"
	case "tcp-tls":
		return "tls://" + endpoint.address
	case "https":
		return redactDNSUpstream(endpoint.address)
	default:
		return endpoint.network + "://" + endpoint.address
	}
}

type previewDNSBudgetKey struct{}

// 主查询和引导查询共用名额，且只在引导完成后占用实际传输名额，避免递归等待死锁。
func acquirePreviewDNS(ctx context.Context) (func(), error) {
	budget, _ := ctx.Value(previewDNSBudgetKey{}).(chan struct{})
	if budget == nil {
		return func() {}, nil
	}
	select {
	case budget <- struct{}{}:
		var once sync.Once
		return func() { once.Do(func() { <-budget }) }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type previewDNSConn struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *previewDNSConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}

func previewDNSUnsupported(detail string) error {
	return failure("PREVIEW_UNSUPPORTED", "域名入口依赖 DNS "+detail+"，独立测速暂不能等价解析；请连接后测速", false)
}

// 独立解析只使用本次配置，不读取或重置 Mihomo 的全局解析器与共享 DNS 连接池。
// 入口解析优先使用 proxy-server-nameserver；只有缺省时才使用 nameserver。
func previewDNSLookup(raw map[string]any) (previewLookup, error) {
	dns, _ := raw["dns"].(map[string]any)
	if value, exists := dns["respect-rules"]; exists && value != nil {
		if _, ok := value.(bool); !ok {
			return nil, failure("INVALID_CONFIG", "DNS respect-rules 必须为布尔值", false)
		}
	}
	servers, err := previewDNSList(dns, "proxy-server-nameserver")
	if err != nil {
		return nil, err
	}
	dedicated := len(servers) != 0
	policyKey := "proxy-server-nameserver-policy"
	if !dedicated {
		if nonemptyPreviewValue(dns[policyKey]) {
			return nil, previewDNSUnsupported("设置了入口策略但缺少 proxy-server-nameserver")
		}
		policyKey = "nameserver-policy"
		// Mihomo 解析 proxy-server-nameserver 时使用 respectRules=false，
		// 避免入口 DNS 按普通流量分流时依赖正在解析的节点。
		// 全局 respect-rules 开启时必须指定入口 DNS，
		// 缺少专用上游的配置会被拒绝。
		if respectRules, _ := dns["respect-rules"].(bool); respectRules {
			return nil, failure("INVALID_CONFIG", "DNS 开启 respect-rules 时必须提供 proxy-server-nameserver", false)
		}
		servers, err = previewDNSList(dns, "nameserver")
		if err != nil {
			return nil, err
		}
	}
	main, err := previewDNSGroup(dns, servers)
	if err != nil {
		return nil, err
	}
	if !dedicated && nonemptyPreviewValue(dns["fallback"]) {
		main, err = previewDNSFallback(dns, main)
		if err != nil {
			return nil, err
		}
	}
	return previewDNSPolicies(dns, policyKey, main)
}

func previewDNSGroup(dns map[string]any, servers []any) (previewLookup, error) {
	endpoints, err := previewDNSEndpoints(servers)
	if err != nil {
		return nil, err
	}
	// 未配置上游时默认使用 system，隔离上次运行的解析器。
	if len(endpoints) == 0 {
		endpoints = []previewDNSEndpoint{{network: "system"}}
	}
	var bootstrap previewLookup
	for _, endpoint := range endpoints {
		if endpoint.network == "system" {
			continue
		}
		if _, err := netip.ParseAddr(endpoint.name); err == nil {
			continue
		}
		defaults, err := previewDNSList(dns, "default-nameserver")
		if err != nil {
			return nil, err
		}
		if len(defaults) != 0 {
			defaults, err := previewDNSEndpoints(defaults)
			if err != nil {
				return nil, err
			}
			for _, upstream := range defaults {
				if upstream.network != "system" {
					if _, err := netip.ParseAddr(upstream.name); err != nil {
						return nil, previewDNSUnsupported("default-nameserver 递归域名引导")
					}
				}
			}
			bootstrap = newPreviewDNSLookup(defaults, nil, false)
		}
		break
	}
	return newPreviewDNSLookup(endpoints, bootstrap, true), nil
}

func previewDNSList(dns map[string]any, key string) ([]any, error) {
	if dns[key] == nil {
		return nil, nil
	}
	list, ok := dns[key].([]any)
	if !ok || len(list) > 16 {
		return nil, previewDNSUnsupported(key + " 格式或上游数量")
	}
	return list, nil
}

func previewDNSEndpoints(values []any) ([]previewDNSEndpoint, error) {
	endpoints := make([]previewDNSEndpoint, 0, len(values))
	for _, value := range values {
		text, ok := value.(string)
		if !ok || text == "" || strings.ContainsAny(text, "\r\n\x00") {
			return nil, previewDNSUnsupported("nameserver 地址格式")
		}
		// DIRECT 明确要求直接访问该 DNS；其他组名/参数需要完整核心的路由语义。
		if before, fragment, found := strings.Cut(text, "#"); found {
			if fragment != "DIRECT" {
				return nil, previewDNSUnsupported("nameserver 分组或额外参数")
			}
			text = before
		}
		if systemDNSServer(text) {
			endpoints = append(endpoints, previewDNSEndpoint{network: "system"})
			continue
		}
		network, address, port := "udp", text, "53"
		if scheme, _, hasScheme := strings.Cut(text, "://"); hasScheme {
			parsed, err := url.Parse(text)
			if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Opaque != "" {
				return nil, previewDNSUnsupported("nameserver 地址或凭据")
			}
			switch scheme {
			case "https":
				if parsed.Port() != "" {
					if value, err := strconv.Atoi(parsed.Port()); err != nil || value < 1 || value > 65535 {
						return nil, previewDNSUnsupported("DoH 端口")
					}
				}
				endpoints = append(endpoints, previewDNSEndpoint{network: scheme, address: parsed.String(), name: parsed.Hostname()})
				continue
			case "udp", "tcp", "tls":
				if parsed.Path != "" || parsed.RawQuery != "" || parsed.ForceQuery {
					return nil, previewDNSUnsupported("nameserver 额外参数")
				}
				// 使用解码后的 Host 恢复网卡区域标识，例如 %25wlan0 → %wlan0。
				network, address = scheme, parsed.Host
			default:
				return nil, previewDNSUnsupported("nameserver 协议")
			}
		}
		if network == "tls" {
			network, port = "tcp-tls", "853"
		}
		if strings.ContainsAny(address, "/?#@") {
			return nil, previewDNSUnsupported("nameserver 协议或额外参数")
		}
		host := address
		if parsedHost, parsedPort, err := net.SplitHostPort(address); err == nil {
			host, port = parsedHost, parsedPort
		} else if ip, err := netip.ParseAddr(strings.Trim(address, "[]")); err == nil {
			host = ip.String()
		} else if strings.Contains(address, ":") {
			return nil, previewDNSUnsupported("nameserver 地址或端口")
		}
		if host == "" || strings.ContainsAny(host, " \t[]") {
			return nil, previewDNSUnsupported("nameserver 主机名")
		}
		if value, err := strconv.Atoi(port); err != nil || value < 1 || value > 65535 {
			return nil, previewDNSUnsupported("nameserver 端口")
		}
		endpoints = append(endpoints, previewDNSEndpoint{network: network, address: net.JoinHostPort(host, port), name: host})
	}
	return endpoints, nil
}

// 入口测速和诊断均合并同级服务器的完整应答。只有解析 DNS 服务器自身的引导查询可提前结束。
func newPreviewDNSLookup(endpoints []previewDNSEndpoint, bootstrap previewLookup, entry bool) previewLookup {
	budget := make(chan struct{}, 8)
	return func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if ctx.Value(previewDNSBudgetKey{}) == nil {
			ctx = context.WithValue(ctx, previewDNSBudgetKey{}, budget)
		}
		types := []uint16{D.TypeA, D.TypeAAAA}
		if network == "ip4" {
			types = types[:1]
		} else if network == "ip6" {
			types = types[1:]
		}
		type reply struct {
			previewRRSet
			kind     uint16
			endpoint int
		}
		batch, _ := ctx.Value(previewBatchDNSKey{}).(*previewBatchDNS)
		observer, _ := ctx.Value(previewDNSDiagnosticKey{}).(*previewDNSDiagnostic)
		diagnosing := entry && observer != nil && observer.host == entryDomainKey(host)
		if entry {
			// 为后续 TCP/协议握手保留时间，失联的 DNS 不应耗尽整次测速。
			budget := 3 * time.Second
			if deadline, ok := ctx.Deadline(); ok {
				budget = min(budget, time.Until(deadline)/2)
			}
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, budget)
			defer cancel()
		}
		cancels := map[uint16]context.CancelFunc{}
		results := make(chan reply, len(endpoints)*len(types))
		for _, kind := range types {
			queryCtx, cancel := context.WithCancel(ctx)
			cancels[kind] = cancel
			defer cancel()
			for index, endpoint := range endpoints {
				go func(index int, endpoint previewDNSEndpoint, kind uint16) {
					q := previewDNSQuestion{endpoint: endpoint, host: host, kind: kind, entry: entry}
					answer := batch.lookup(queryCtx, q, func() previewRRSet { return q.exchange(queryCtx, bootstrap) })
					results <- reply{previewRRSet: answer, kind: kind, endpoint: index}
				}(index, endpoint, kind)
			}
		}
		failures := make([]error, len(endpoints)*len(types))
		addresses := map[uint16][]netip.Addr{}
		finished := map[uint16]bool{}
		answered := map[uint16]int{}
		var ipv6Wait <-chan time.Time
		var ipv6Timer *time.Timer
		defer func() {
			if ipv6Timer != nil {
				ipv6Timer.Stop()
			}
		}()
		for remaining := len(endpoints) * len(types); remaining > 0; remaining-- {
			select {
			case <-ctx.Done():
				if ips := append(addresses[D.TypeA], addresses[D.TypeAAAA]...); len(ips) > 0 {
					return ips, nil
				}
				return nil, errors.Join(ctx.Err(), errors.Join(failures...))
			case <-ipv6Wait:
				// 与固定内核一致：IPv4 已就绪时不让失联的 AAAA 请求占满节点总预算。
				return append(addresses[D.TypeA], addresses[D.TypeAAAA]...), nil
			case result := <-results:
				if finished[result.kind] {
					continue
				}
				answered[result.kind]++
				if len(result.ips) > 0 {
					for _, ip := range result.ips {
						if !slices.Contains(addresses[result.kind], ip) {
							addresses[result.kind] = append(addresses[result.kind], ip)
						}
					}
				}
				if diagnosing {
					observer.answer(host, D.TypeToString[result.kind], endpoints[result.endpoint], result.endpoint, result.ips, result.ttl)
				}
				if (!entry && len(result.ips) > 0) || answered[result.kind] == len(endpoints) {
					finished[result.kind] = true
					cancels[result.kind]()
				}
				if !diagnosing && result.kind == D.TypeA && finished[D.TypeA] && len(addresses[D.TypeA]) > 0 && len(types) == 2 && !finished[D.TypeAAAA] && ipv6Timer == nil {
					ipv6Timer = time.NewTimer(100 * time.Millisecond)
					ipv6Wait = ipv6Timer.C
				}
				if result.err != nil {
					slot := result.endpoint*len(types) + slices.Index(types, result.kind)
					failures[slot] = fmt.Errorf("%s %w", D.TypeToString[result.kind], mdns.NodexDNSError(endpoints[result.endpoint].label(), result.err))
				}
				if len(finished) == len(types) {
					// 不能因 AAAA 抢先返回就丢掉 IPv4，否则 IPv6 不可达时失去回退地址。
					ips := append(addresses[D.TypeA], addresses[D.TypeAAAA]...)
					if len(ips) > 0 {
						return ips, nil
					}
				}
			}
		}
		if err := errors.Join(failures...); err != nil {
			return nil, &net.DNSError{Name: host, Err: err.Error()}
		}
		return nil, &net.DNSError{Name: host, Err: "独立入口 DNS 没有返回有效地址", IsNotFound: true}
	}
}

// TLS 配置由调用者独占，默认仅信任系统证书；测试可给自身对端的 CA，不修改系统证书库。
func exchangePreviewDNS(ctx context.Context, endpoint previewDNSEndpoint, bootstrap previewLookup, message *D.Msg, config *tls.Config) (*D.Msg, error) {
	if config == nil {
		config = &tls.Config{MinVersion: tls.VersionTLS12, ServerName: endpoint.name}
	}
	if endpoint.network != "https" {
		address := endpoint.address
		if _, err := netip.ParseAddr(endpoint.name); err != nil {
			if bootstrap == nil {
				return nil, previewDNSUnsupported("DNS 上游域名引导")
			}
			ips, err := bootstrap(ctx, "ip", endpoint.name)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, &net.DNSError{Name: endpoint.name, IsNotFound: true}
			}
			_, port, _ := net.SplitHostPort(endpoint.address)
			address = net.JoinHostPort(ips[0].String(), port)
		}
		client := &D.Client{Net: endpoint.network, TLSConfig: config, Dialer: &net.Dialer{Control: dialer.DefaultSocketHook}}
		release, err := acquirePreviewDNS(ctx)
		if err != nil {
			return nil, err
		}
		defer release()
		connection, err := client.DialContext(ctx, address)
		if err != nil {
			return nil, err
		}
		defer connection.Close()
		// UDP/TCP 的读取不能只依赖绝对超时；同组其他上游成功后也须立即释放输家连接。
		stop := context.AfterFunc(ctx, func() { _ = connection.Close() })
		defer stop()
		response, _, err := client.ExchangeWithConnContext(ctx, message, connection)
		if err == nil && response.Truncated && endpoint.network == "udp" {
			_ = connection.Close()
			release()
			endpoint.network = "tcp"
			return exchangePreviewDNS(ctx, endpoint, bootstrap, message, config)
		}
		return response, err
	}
	transport := &http.Transport{Proxy: nil, TLSClientConfig: config, DisableKeepAlives: true, DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		var ips []netip.Addr
		if ip, err := netip.ParseAddr(host); err == nil {
			ips = []netip.Addr{ip}
		} else {
			if bootstrap == nil {
				return nil, previewDNSUnsupported("DoH 域名引导")
			}
			ips, err = bootstrap(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
		}
		release, err := acquirePreviewDNS(ctx)
		if err != nil {
			return nil, err
		}
		for _, ip := range ips {
			conn, nextErr := (&net.Dialer{Control: dialer.DefaultSocketHook}).DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if nextErr == nil {
				return &previewDNSConn{Conn: conn, release: release}, nil
			}
			err = nextErr
		}
		release()
		if err == nil {
			err = &net.DNSError{Name: host, IsNotFound: true}
		}
		return nil, err
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	wire, err := message.Pack()
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.address, bytes.NewReader(wire))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/dns-message")
	request.Header.Set("Accept", "application/dns-message")
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("DoH 返回 HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 65536))
	if err != nil {
		return nil, err
	}
	if len(body) > 65535 {
		return nil, fmt.Errorf("DoH 应答超过 DNS 消息上限")
	}
	answer := new(D.Msg)
	if err := answer.Unpack(body); err != nil {
		return nil, err
	}
	if !answer.Response || answer.Truncated || answer.Id != message.Id || len(answer.Question) != len(message.Question) {
		return nil, fmt.Errorf("DoH 应答与请求不匹配")
	}
	for index, question := range message.Question {
		got := answer.Question[index]
		if !strings.EqualFold(got.Name, question.Name) || got.Qtype != question.Qtype || got.Qclass != question.Qclass {
			return nil, fmt.Errorf("DoH 应答与请求不匹配")
		}
	}
	return answer, nil
}
