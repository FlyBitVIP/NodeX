package coreadapter

import (
	"context"
	"slices"
	"strings"
	"sync"

	"github.com/metacubex/mihomo/component/trie"
	C "github.com/metacubex/mihomo/constant"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

type entryReferenceServer struct {
	config   mdns.NameServer
	label    string
	index    int
	resolver *mdns.Resolver
}

type entryReferencePolicy struct {
	domains *trie.DomainTrie[[]*entryReferenceServer]
	matcher C.DomainMatcher
	servers []*entryReferenceServer
}

type entryReferenceServers struct {
	main     []*entryReferenceServer
	all      []*entryReferenceServer
	policies []entryReferencePolicy
}

// 与 Mihomo dns.NewResolver 的 policy 顺序一致：连续的普通域名由同一棵官方 Trie
// 选择更具体的规则，遇到 Matcher 则分段。命中但没有可信上游时必须停止，不能回退到 main。
func newEntryReferenceServers(main []mdns.NameServer, policies []mdns.Policy, base mdns.Config) *entryReferenceServers {
	return newEntryServers(main, policies, base, true)
}

func newEntryServers(main []mdns.NameServer, policies []mdns.Policy, base mdns.Config, encryptedOnly bool) *entryReferenceServers {
	s := &entryReferenceServers{}
	s.main = s.addServers(main, base, encryptedOnly)
	for _, rule := range policies {
		servers := s.addServers(rule.NameServers, base, encryptedOnly)
		if rule.Matcher != nil {
			s.policies = append(s.policies, entryReferencePolicy{matcher: rule.Matcher, servers: servers})
			continue
		}
		if len(s.policies) == 0 || s.policies[len(s.policies)-1].domains == nil {
			s.policies = append(s.policies, entryReferencePolicy{domains: trie.New[[]*entryReferenceServer]()})
		}
		// 无效的域名模式在官方 makePolicy 中也不参与匹配。
		_ = s.policies[len(s.policies)-1].domains.Insert(rule.Domain, servers)
	}
	for _, policy := range s.policies {
		if policy.domains != nil {
			policy.domains.Optimize()
		}
	}
	return s
}

func (s *entryReferenceServers) addServers(names []mdns.NameServer, base mdns.Config, encryptedOnly bool) []*entryReferenceServer {
	for _, ns := range names {
		if ns.Net == "rcode" {
			if encryptedOnly {
				return nil
			}
			names = []mdns.NameServer{ns} // 固定应答优先，不能绕过它查询其他服务器。
			break
		}
	}
	var selected []*entryReferenceServer
	for _, ns := range names {
		addr := ns.Addr
		switch ns.Net {
		case "https":
			if encryptedOnly && !strings.HasPrefix(addr, "https://") {
				continue // 官方同时用 https 这个传输类型表示明文 HTTP。
			}
		case "tls", "quic":
			addr = ns.Net + "://" + addr
		default:
			if encryptedOnly {
				continue
			}
			switch ns.Net {
			case "", "udp":
				addr = "udp://" + addr
			case "system":
				addr = "system"
			default:
				addr = ns.Net + "://" + addr
			}
		}
		if encryptedOnly && ns.Params["skip-cert-verify"] == "true" {
			continue
		}
		index := slices.IndexFunc(s.all, func(server *entryReferenceServer) bool { return server.config.Equal(ns) })
		if index < 0 {
			// 单上游解析器保留完整传输配置、引导 DNS 和路由，每个返回值都有确定的来源。
			base.Main = []mdns.NameServer{ns}
			server := &entryReferenceServer{config: ns, label: redactDNSUpstream(addr), index: len(s.all), resolver: mdns.NewResolver(base).Resolver}
			s.all = append(s.all, server)
			index = len(s.all) - 1
		}
		if server := s.all[index]; !slices.Contains(selected, server) {
			selected = append(selected, server)
		}
	}
	return selected
}

func (s *entryReferenceServers) forDomain(host string) []*entryReferenceServer {
	if servers, ok := s.match(host); ok {
		return servers
	}
	return s.main
}

func (s *entryReferenceServers) match(host string) ([]*entryReferenceServer, bool) {
	for _, policy := range s.policies {
		if policy.domains != nil {
			if node := policy.domains.Search(host); node != nil {
				return node.Data(), true
			}
		} else if policy.matcher.MatchDomain(host) {
			return policy.servers, true
		}
	}
	return nil, false
}

type entryReferenceReply struct {
	msg      *D.Msg
	upstream string
}

// 首个成功应答立即可读。官方 ExchangeContext 遇到取消会异步补查，因此不
// 因另一上游获选而取消已发出的请求；调用方在所有请求收尾前仍持有本轮限流名额。
func (s *entryReferenceServers) exchange(ctx context.Context, host string, q *D.Msg) (<-chan entryReferenceReply, <-chan struct{}) {
	first := make(chan entryReferenceReply, 1)
	done := make(chan struct{})
	var workers sync.WaitGroup
	var won sync.Once
	for _, server := range s.forDomain(host) {
		workers.Go(func() {
			// 核对结果由外层按入口 TTL 管理，禁止上游私有缓存再次返回过期地址。
			server.resolver.ClearCache()
			msg, err := server.resolver.ExchangeContext(ctx, q.Copy())
			if err == nil && msg != nil {
				// 先选本次成功应答，再提取该地址族的 IP；正常的空回答也可获选。
				won.Do(func() { first <- entryReferenceReply{msg: msg, upstream: server.label} })
			}
		})
	}
	go func() {
		workers.Wait()
		close(first)
		close(done)
	}()
	return first, done
}
