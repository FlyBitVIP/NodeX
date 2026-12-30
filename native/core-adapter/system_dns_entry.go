package coreadapter

import (
	"context"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"

	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// 同一订阅可以跨越多次物理链路切换。保留调用方持有的作用域，每次整体交换
// 入口解析器和其 TTL 缓存，旧网络尚未完成的查询只能写入旧缓存。
type liveEntryDNS struct {
	ctx    context.Context
	config *config.DNS
	active atomic.Pointer[entryDNSResolver]
}

func newLiveEntryDNS(ctx context.Context, cfg *config.Config, mapper resolver.Enhancer, dns []string) *liveEntryDNS {
	if cfg == nil || cfg.DNS == nil || !cfg.DNS.Enable {
		return nil
	}
	live := &liveEntryDNS{ctx: ctx, config: cfg.DNS}
	live.update(cfg, mapper, dns)
	return live
}

func (r *liveEntryDNS) update(cfg *config.Config, mapper resolver.Enhancer, dns []string) {
	if len(dns) > 0 {
		// 普通 system 查询可以用首个应答。节点入口则必须逐一查询所有物理上游，
		// 按真实来源合并结果，保留多地址竞速、故障重试及诊断的逐地址 TTL。
		cfg = &config.Config{General: cfg.General, DNS: expandPhysicalDNS(cfg.DNS, physicalNameservers(dns))}
	}
	old := r.active.Swap(newEntryDNSResolver(r.ctx, cfg, mapper))
	old.close()
}

func (r *liveEntryDNS) close() {
	if r != nil {
		r.active.Load().close()
	}
}

func (r *liveEntryDNS) exchange(ctx context.Context, query *D.Msg) (entryDNSAnswer, error) {
	return r.active.Load().exchange(ctx, query)
}

func (r *liveEntryDNS) invalidate(host string) {
	r.active.Load().invalidate(host)
}

func physicalNameservers(values []string) []mdns.NameServer {
	servers := make([]mdns.NameServer, 0, len(values))
	for _, value := range values {
		server := mdns.NameServer{Addr: value}
		if strings.HasPrefix(value, "udp://") {
			// 解开 setSystemDNS 对 IPv6 链路本地接口名的 URL 转义。
			u, err := url.Parse(value)
			if err != nil {
				continue
			}
			server.Addr, server.ProxyName = u.Host, u.Fragment
			// 仅宿主提供、已规范化的 IPv6 物理 DNS 可以获得这个适配器。
			// 用户配置中的 #DIRECT 和普通代理连接仍走原有地址族限制。
			if addr, err := netip.ParseAddrPort(server.Addr); err == nil &&
				addr.Addr().Unmap().Is6() && server.ProxyName == "DIRECT" {
				server.ProxyAdapter = newPhysicalDNSv6(addr)
			}
		}
		servers = append(servers, server)
	}
	return servers
}

func expandPhysicalDNS(source *config.DNS, physical []mdns.NameServer) *config.DNS {
	expand := func(servers []mdns.NameServer) []mdns.NameServer {
		out := make([]mdns.NameServer, 0, len(servers))
		for _, server := range servers {
			if server.Net == "system" {
				for _, upstream := range physical {
					// system 的 ECS、禁用查询类型等包装参数仍作用于每一个物理上游。
					upstream.Params = server.Params
					out = append(out, upstream)
				}
			} else {
				out = append(out, server)
			}
		}
		return out
	}
	policies := func(rules []mdns.Policy) []mdns.Policy {
		out := slices.Clone(rules)
		for i := range out {
			out[i].NameServers = expand(out[i].NameServers)
		}
		return out
	}
	d := *source
	d.NameServer, d.Fallback = expand(d.NameServer), expand(d.Fallback)
	d.DefaultNameserver = expand(d.DefaultNameserver)
	d.DirectNameServer = expand(d.DirectNameServer)
	d.ProxyServerNameserver = expand(d.ProxyServerNameserver)
	d.NameServerPolicy, d.ProxyServerPolicy = policies(d.NameServerPolicy), policies(d.ProxyServerPolicy)
	return &d
}
