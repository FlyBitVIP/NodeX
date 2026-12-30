package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/provider"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
	D "github.com/miekg/dns"
	"go.yaml.in/yaml/v3"
)

// 每个建连请求拥有自己的失败地址集合。只在 Mihomo 返回代理流之前重试；
// 流一旦交给业务，读取、写入及目标端错误不会重放任何已提交的数据。
type nodeRetryKey struct{}

func init() {
	// 在 provider 应用筛选和覆写后、向策略组和健康检查发布新节点前装入重试。
	// 首次加载和每次后台刷新都经过同一个入口，无需替换正在使用的代理实例。
	provider.NodexPrepareProviderProxy = installNodeEntryRetry
}

type nodeDialRound struct {
	refreshed     bool
	host          string
	mu            sync.Mutex
	excluded      map[netip.Addr]bool
	allowed       map[netip.Addr]bool
	previous      []netip.Addr // 独立测速复用本轮 DNS 实际返回的地址和次序。
	eligible      []netip.Addr
	filtered      bool // 解析有应答，但本轮没有未尝试的地址。
	scope         *dnsResolverScope
	connected     netip.Addr
	wireAttempted bool
	tlsWire       *diagnosisTLSWire // 仅独立诊断实例安装，用本轮的协议返回值结束同一条握手的观测。
	cancel        context.CancelFunc
	timer         *time.Timer
	closed        bool
}

func (r *nodeDialRound) candidates(ctx context.Context, host string, scope *dnsResolverScope, ips []netip.Addr) []netip.Addr {
	if r == nil || r.host != entryDomainKey(host) {
		return ips
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return ips
	}
	if scope != nil {
		r.scope = scope
	}
	out := make([]netip.Addr, 0, len(ips))
	for _, raw := range ips {
		ip := raw.Unmap()
		if !r.excluded[ip] && (r.allowed == nil || r.allowed[ip]) {
			out = append(out, ip)
			if !slices.Contains(r.eligible, ip) {
				r.eligible = append(r.eligible, ip)
			}
		}
	}
	if len(ips) > 0 && len(out) == 0 {
		r.filtered = true
	}
	if len(out) > 0 && r.timer == nil {
		// 单地址不提前截断调用方的超时。A、AAAA 可能分别返回，只有实际
		// 出现第二个不同的可用地址后，才为下一轮握手预留时间。
		wait := dialer.DefaultTCPTimeout
		if deadline, ok := ctx.Deadline(); ok {
			if len(r.eligible) == 1 {
				return out
			}
			wait = min(wait, time.Until(deadline)*2/3)
		}
		if wait > 0 {
			r.timer = time.AfterFunc(wait, r.cancel)
		}
	}
	return out
}

type nodeRetryWire struct {
	C.Dialer
	host string
}

func (w *nodeRetryWire) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound)
	host, _, _ := net.SplitHostPort(address)
	if round == nil || entryDomainKey(host) != w.host || !strings.HasPrefix(network, "tcp") {
		return w.Dialer.DialContext(ctx, network, address)
	}
	conn, err := w.Dialer.DialContext(ctx, network, address)
	round.mu.Lock()
	round.wireAttempted = true
	if err == nil && conn != nil && conn.RemoteAddr() != nil {
		if peer, e := netip.ParseAddrPort(conn.RemoteAddr().String()); e == nil {
			round.connected = peer.Addr().Unmap()
		}
	}
	round.mu.Unlock()
	return conn, err
}

type retryNodeAdapter struct {
	C.ProxyAdapter
	host string
	opts []dialer.Option
}

func (a *retryNodeAdapter) DialOptions() []dialer.Option { return a.opts }

// 同一个正式实例执行协议，AnyTLS 的活动会话和会话池都保留。各轮仅从
// 正常节点解析器给出的当前 RRset 中排除失败的 TCP 对端，TLS 的 SNI、
// 证书校验、节点认证和代理配置始终由原协议实例执行。
func (a *retryNodeAdapter) DialContext(ctx context.Context, m *C.Metadata) (C.Conn, error) {
	return establishNodeStream(ctx, a.host, func(next context.Context) (C.Conn, error) { return a.ProxyAdapter.DialContext(next, m) })
}
func (a *retryNodeAdapter) ListenPacketContext(ctx context.Context, m *C.Metadata) (C.PacketConn, error) {
	if a.Type() != C.AnyTLS {
		return a.ProxyAdapter.ListenPacketContext(ctx, m)
	}
	return establishNodeStream(ctx, a.host, func(next context.Context) (C.PacketConn, error) { return a.ProxyAdapter.ListenPacketContext(next, m) })
}

func establishNodeStream[T any](ctx context.Context, host string, dial func(context.Context) (T, error)) (T, error) {
	excluded := make(map[netip.Addr]bool)
	var allowed map[netip.Addr]bool
	var previous []netip.Addr
	var zero T
	var failures []error
	refreshed := false
	for {
		child, cancel := context.WithCancelCause(ctx)
		round := &nodeDialRound{host: host, excluded: excluded, allowed: allowed, previous: previous, refreshed: refreshed,
			cancel: func() { cancel(context.DeadlineExceeded) }}
		value, err := dial(context.WithValue(child, nodeRetryKey{}, round))
		round.mu.Lock()
		round.closed = true
		if round.timer != nil {
			round.timer.Stop()
		}
		peer, eligible, scope, attempted := round.connected, round.eligible, round.scope, round.wireAttempted
		noNewAddress := round.filtered && len(eligible) == 0
		tlsWire := round.tlsWire
		round.mu.Unlock()
		cause := context.Cause(child)
		cancel(nil)
		// 子轮超时不能抹掉已用完的补拨标记，否则隧道层还会把请求重新发起。
		var exhausted interface{ NodexAnyTLSRetryExhausted() }
		recovered := errors.As(err, &exhausted)
		if !recovered && errors.Is(cause, context.DeadlineExceeded) && errors.Is(err, context.Canceled) {
			err = context.DeadlineExceeded
		}
		tlsWire.finish(err)
		if err == nil {
			return value, nil
		}
		// AnyTLS 在发送业务数据前已重试一次，此处跳过逐地址重试，避免多次重复拨号。
		if recovered {
			return zero, err
		}
		// 刷新 DNS 仍返回原 IP 时，底层拨号器会把过滤后的空列表当作
		// 解析失败。此处保留真正的连接/握手错误，避免误报 DNS 故障。
		if noNewAddress && len(failures) != 0 {
			return zero, errors.Join(failures...)
		}
		failures = append(failures, err)
		if !attempted || len(eligible) == 0 || ctx.Err() != nil {
			return zero, errors.Join(failures...)
		}
		if peer.IsValid() {
			excluded[peer] = true
			if trace, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace); trace != nil {
				trace.protocolRejected(peer, err)
			}
			if slices.ContainsFunc(eligible, func(ip netip.Addr) bool { return !excluded[ip] }) {
				previous = eligible
				allowed = make(map[netip.Addr]bool, len(eligible))
				for _, ip := range eligible {
					allowed[ip] = true
				}
				continue
			}
		} else {
			for _, ip := range eligible {
				excluded[ip] = true
			}
		}
		// 当前应答内的地址均已试过，只刷新该域名一次，只尝试新答复中的新 IP。
		// 私有 DNS 与 public DNS、不同订阅或不同配置代次不可混用。
		if refreshed || scope == nil || scope.entry == nil || scope.entry.ctx.Err() != nil {
			return zero, errors.Join(failures...)
		}
		refreshed = true
		allowed = nil
		previous = nil
		scope.entry.invalidate(host)
	}
}

func (r *entryDNSResolver) invalidate(host string) {
	r.mu.Lock()
	delete(r.cache, entryReferenceKey{host: host, kind: D.TypeA})
	delete(r.cache, entryReferenceKey{host: host, kind: D.TypeAAAA})
	r.mu.Unlock()
}

func installEntryRetries(cfg *config.Config, data []byte) error {
	var raw struct {
		Proxies []map[string]any `yaml:"proxies"`
	}
	if err := yaml.Unmarshal(data, &raw); err != nil {
		return err
	}
	for _, m := range raw.Proxies {
		name, _ := m["name"].(string)
		if err := installNodeEntryRetry(cfg.Proxies[name], m, tunnel.Tunnel); err != nil {
			return err
		}
	}
	return nil
}

// 首次加载和仅改名的热更新都在新节点发布前装入拨号器，保留 Mihomo 的代理对象及组引用。
// 链式上游自行解析，IP 字面量及未公开 TCP 拨号选项的协议沿用各自的实现。
func installNodeEntryRetry(proxy C.Proxy, m map[string]any, nodeTunnel C.Tunnel) error {
	p, ok := proxy.(*adapter.Proxy)
	if !ok {
		return nil
	}
	installDelayProbe(p, m, nodeTunnel)
	switch p.Type() {
	case C.AnyTLS, C.Http, C.Socks5, C.Vless, C.Vmess, C.Trojan, C.Shadowsocks, C.ShadowsocksR, C.Snell, C.Ssh:
	default:
		return nil
	}
	host, _, err := net.SplitHostPort(p.Addr())
	if err != nil || host == "" {
		return nil
	}
	if _, err := netip.ParseAddr(host); err == nil || p.ProxyInfo().DialerProxy != "" {
		return nil
	}
	base, ok := p.Adapter().(interface{ DialOptions() []dialer.Option })
	if !ok {
		return nil
	}
	host = entryDomainKey(host)
	opts := base.DialOptions()
	wire := &nodeRetryWire{Dialer: dialer.NewDialer(opts...), host: host}
	fresh, err := adapter.ParseProxy(m, adapter.WithDialerForAPI(wire), adapter.WithTunnelForAPI(nodeTunnel), adapter.WithProviderName(p.ProxyInfo().ProviderName))
	if err != nil {
		return err
	}
	old := p.ProxyAdapter
	p.ProxyAdapter = &retryNodeAdapter{ProxyAdapter: fresh.Adapter(), host: host, opts: opts}
	_ = old.Close()
	return nil
}
