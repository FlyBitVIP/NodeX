package coreadapter

import (
	"context"
	"net/netip"
	"slices"
	"sync/atomic"

	mdns "github.com/metacubex/mihomo/dns"
)

type ruleDNSKey struct{}

// 地址仅供本次规则匹配和后续拨号使用。若写入全局域名缓存，在 TTL 为零、
// 订阅变更或物理网络切换时，后续连接可能复用失效的地址。
type ruleDNSLookup struct {
	scope   *dnsResolverScope
	network string
	host    string
	answer  atomic.Pointer[ruleDNSAnswer]
}

type ruleDNSAnswer struct {
	family uint16
	ips    []netip.Addr
}

// NodexWithRuleDNS 仅由 Mihomo 的规则 ResolveIP 回调调用。域名规则直接命中时
// 不预解析，也不为它分配上下文。独立的 direct-nameserver 始终执行自己的策略。
func (r *observedResolver) NodexWithRuleDNS(ctx context.Context, host string) context.Context {
	if !r.scope.directUsesDefault {
		return ctx
	}
	return context.WithValue(ctx, ruleDNSKey{}, &ruleDNSLookup{
		scope: r.scope, network: mdns.NodexDNSNetwork(), host: host,
	})
}

func (r *observedResolver) lookupWithRuleDNS(ctx context.Context, host string, family uint16,
	lookup func(context.Context, string) ([]netip.Addr, error),
) (ips []netip.Addr, err error, reused bool) {
	entry, _ := ctx.Value(ruleDNSKey{}).(*ruleDNSLookup)
	if entry != nil && entry.scope == r.scope && entry.host == host && entry.network == mdns.NodexDNSNetwork() && ctx.Err() == nil {
		switch r.initiator {
		case dnsInitiatorOther:
			ips, err = lookup(ctx, host)
			if err == nil && len(ips) > 0 && ctx.Err() == nil {
				// 保留完整候选集，TCP 并发拨号和双栈回退仍由 Mihomo 决定。
				entry.answer.Store(&ruleDNSAnswer{family: family, ips: slices.Clone(ips)})
			}
			return ips, err, false
		case dnsInitiatorDirect:
			// 首次直连只消费一次。失败重拨、地址族不一致时仍可获得新的 DNS 应答。
			if answer := entry.answer.Swap(nil); answer != nil && answer.family == family {
				return answer.ips, nil, true
			}
		}
	}
	ips, err = lookup(ctx, host)
	return ips, err, false
}
