package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
	"golang.org/x/sync/singleflight"
)

// 节点入口频繁切换地址。只缩短较长的应答，不延长零 TTL 或更短的别名记录。
const maxEntryTTLSeconds uint32 = 10

// 一个内核配置代次只拥有一个入口解析器。业务拨号、诊断和入口 DNS 查询共用
// 一份有严格 TTL 的结果；其他域名继续由 Mihomo 普通解析器处理。
type entryDNSResolver struct {
	ctx      context.Context
	servers  *entryReferenceServers
	fallback []*entryReferenceServer
	config   *config.DNS
	mapper   resolver.Enhancer
	mu       sync.Mutex
	cache    map[entryReferenceKey]entryDNSAnswer
	group    singleflight.Group
}

type entryDNSAnswer struct {
	msg        *D.Msg
	sources    map[string][]string
	byResolver diagnosisResolverAnswers
	cached     bool
	mapped     bool
	start      time.Time
	expires    time.Time
}

func newEntryDNSResolver(ctx context.Context, cfg *config.Config, mapper resolver.Enhancer) *entryDNSResolver {
	if cfg == nil || cfg.DNS == nil || !cfg.DNS.Enable {
		return nil
	}
	d := cfg.DNS
	main, policies := d.ProxyServerNameserver, d.ProxyServerPolicy
	dedicated := len(main) != 0
	if !dedicated {
		main, policies = d.NameServer, d.NameServerPolicy
	}
	base := mdns.Config{Default: d.DefaultNameserver, IPv6: d.IPv6 && cfg.General != nil && cfg.General.IPv6, IPv6Timeout: d.IPv6Timeout, CacheMaxSize: 64}
	servers := newEntryServers(main, policies, base, false)
	r := &entryDNSResolver{ctx: ctx, config: d, servers: servers, mapper: mapper, cache: make(map[entryReferenceKey]entryDNSAnswer)}
	if !dedicated {
		r.fallback = servers.addServers(d.Fallback, base, false)
	}
	return r
}

func (r *entryDNSResolver) close() {
	if r != nil {
		for _, server := range r.servers.all {
			server.resolver.ResetConnection()
		}
	}
}

func (r *entryDNSResolver) exchange(ctx context.Context, q *D.Msg) (entryDNSAnswer, error) {
	if q == nil || len(q.Question) != 1 {
		return entryDNSAnswer{}, errors.New("缺少入口 DNS 问题")
	}
	question := q.Question[0]
	key := entryReferenceKey{host: entryDomainKey(question.Name), kind: question.Qtype}
	result := r.group.DoChan(question.String(), func() (any, error) {
		r.mu.Lock()
		previous, ok := r.cache[key]
		r.mu.Unlock()
		now := time.Now()
		if ok && now.Before(previous.expires) {
			previous.cached = true
			return previous, nil
		}
		// transport 由官方根据最终配置创建，保留引导 DNS、接口、路由和证书校验。
		// 各上游的成功应答独立保留，配置切换时取消旧配置下的全部查询。
		budget := resolver.DefaultDNSTimeout
		if deadline, ok := ctx.Deadline(); ok {
			// 留出返回已成功应答和接续拨号的时间；是否截断只取决于请求预算，
			// 不因快速空应答、映射应答或最快的单个 A 提前结束收集。
			budget = min(budget, max(time.Millisecond, time.Until(deadline)*9/10))
		}
		lookup, cancel := context.WithTimeout(r.ctx, budget)
		defer cancel()
		answer, err := r.resolve(lookup, key.host, q)
		if err == nil && time.Now().Before(answer.expires) {
			r.mu.Lock()
			if len(r.cache) >= 1024 {
				for old, item := range r.cache {
					if !now.Before(item.expires) {
						delete(r.cache, old)
					}
				}
				if len(r.cache) >= 1024 {
					for old := range r.cache {
						delete(r.cache, old)
						break
					}
				}
			}
			r.cache[key] = answer
			r.mu.Unlock()
		}
		return answer, err
	})
	select {
	case <-ctx.Done():
		return entryDNSAnswer{}, ctx.Err()
	case <-r.ctx.Done():
		return entryDNSAnswer{}, r.ctx.Err()
	case v := <-result:
		if v.Err != nil {
			a, _ := v.Val.(entryDNSAnswer)
			a.msg = nil // 失败不能向业务拨号或 DNS 历史提供合成的成功应答。
			return a, v.Err
		}
		a := v.Val.(entryDNSAnswer)
		a.msg = a.msg.Copy()
		a.msg.Id = q.Id
		elapsed := uint32(time.Since(a.start) / time.Second)
		for _, rr := range a.msg.Answer {
			rr.Header().Ttl -= min(rr.Header().Ttl, elapsed)
		}
		return a, nil
	}
}

// 先匹配 nameserver-policy，再按 Mihomo 的域名/IP 条件决定是否采用 fallback。
// 只合并同一已选 DNS 组的应答，避免跨分流规则拼接地址。
func (r *entryDNSResolver) resolve(ctx context.Context, host string, q *D.Msg) (entryDNSAnswer, error) {
	if matched, ok := r.servers.match(host); ok && len(matched) > 0 {
		return r.collect(ctx, matched, q)
	}
	if len(r.fallback) == 0 {
		return r.collect(ctx, r.servers.main, q)
	}
	for _, filter := range r.config.FallbackDomainFilter {
		if filter.MatchDomain(host) {
			return r.collect(ctx, r.fallback, q)
		}
	}
	type reply struct {
		a   entryDNSAnswer
		err error
	}
	var fallback chan reply
	if !r.config.FallbackLazyQuery {
		fallback = make(chan reply, 1)
		go func() { a, err := r.collect(ctx, r.fallback, q); fallback <- reply{a, err} }()
	}
	main, err := r.collect(ctx, r.servers.main, q)
	if err == nil && len(main.sources) > 0 {
		acceptable := true
		for s := range main.sources {
			ip := netip.MustParseAddr(s)
			for _, filter := range r.config.FallbackIPFilter {
				if filter.MatchIp(ip) {
					acceptable = false
					break
				}
			}
		}
		if acceptable {
			return main, nil
		}
	}
	var backup reply
	if fallback != nil {
		backup = <-fallback
	} else {
		backup.a, backup.err = r.collect(ctx, r.fallback, q)
	}
	if backup.err != nil && err != nil {
		return backup.a, errors.Join(err, backup.err)
	}
	return backup.a, backup.err
}

func (r *entryDNSResolver) collect(ctx context.Context, servers []*entryReferenceServer, q *D.Msg) (entryDNSAnswer, error) {
	a := entryDNSAnswer{sources: make(map[string][]string), byResolver: make(diagnosisResolverAnswers), start: time.Now()}
	a.msg = new(D.Msg)
	a.msg.SetReply(q)
	type reply struct {
		msg    *D.Msg
		server *entryReferenceServer
		err    error
	}
	results := make(chan reply, len(servers))
	for _, s := range servers {
		a.byResolver.add(diagnosisResolverKey{upstream: s.label, index: s.index}, "", nil)
		go func() {
			// 官方普通缓存会先返回 TTL 已过期的答案再异步更新。入口处已有严格缓存，
			// 此处只清单个上游的私有缓存，避免 TTL 到期后的首次建连继续使用旧 IP。
			s.resolver.ClearCache()
			msg, err := exchangeEntryRRSet(ctx, q, s.resolver.ExchangeContext)
			results <- reply{msg, s, err}
		}()
	}
	var errs []error
	answered := false
	var usable []string
	ttls := make(map[string]uint32)
collect:
	for range servers {
		var v reply
		select {
		case v = <-results:
		case <-ctx.Done():
			errs = append(errs, ctx.Err())
			break collect
		}
		if v.err != nil || v.msg == nil {
			if v.err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", v.server.label, v.err))
			}
			continue
		}
		if !answered || v.msg.Rcode == D.RcodeSuccess {
			a.msg.Rcode = v.msg.Rcode
		}
		answered = true
		values, _ := entryReferenceAnswerValues(q, v.msg, nil, true)
		if values == nil {
			continue
		}
		effectiveTTL := entryResponseTTLs(q, v.msg)
		key := diagnosisResolverKey{upstream: v.server.label, index: v.server.index}
		for _, s := range values.Addresses {
			ip := netip.MustParseAddr(s)
			if entryMapped(ip, r.mapper) {
				a.mapped = true
				// 外层代理的基准测试段应答不能发往真实节点。用户自定义的
				// FakeIP 池也可能覆盖真实私网服务器，其地址与本机映射碰撞
				// 不证明这条独立上游应答系伪造；保留真实拨号，展示端单独判别。
				if dnsBenchmarkRange.Contains(ip) {
					continue
				}
			}
			if _, ok := a.sources[s]; !ok {
				usable = append(usable, s)
				ttls[s] = effectiveTTL[s]
			}
			ttls[s] = min(ttls[s], effectiveTTL[s])
			if !slices.Contains(a.sources[s], v.server.label) {
				a.sources[s] = append(a.sources[s], v.server.label)
			}
			if ttl, recorded := effectiveTTL[s]; recorded {
				a.byResolver.add(key, s, &ttl)
			} else {
				a.byResolver.add(key, s, nil)
			}
		}
	}
	if !answered {
		if len(errs) == 0 {
			return a, errors.New("没有可用的节点入口 DNS 服务器")
		}
		return a, errors.Join(errs...)
	}
	for _, s := range usable {
		ip := netip.MustParseAddr(s)
		// 只沿当前问题的 CNAME 链采集地址。归并后的响应不用于外部 DNS 服务。
		h := D.RR_Header{Name: q.Question[0].Name, Rrtype: q.Question[0].Qtype, Class: D.ClassINET, Ttl: ttls[s]}
		if ip.Is4() {
			a.msg.Answer = append(a.msg.Answer, &D.A{Hdr: h, A: net.IP(ip.AsSlice())})
		} else {
			a.msg.Answer = append(a.msg.Answer, &D.AAAA{Hdr: h, AAAA: net.IP(ip.AsSlice())})
		}
		expires := a.start.Add(time.Second * time.Duration(ttls[s]))
		if a.expires.IsZero() || expires.Before(a.expires) {
			a.expires = expires
		}
		slices.Sort(a.sources[s])
	}
	return a, nil
}

// 对于 CNAME，入口地址的有效期取整条别名链和该地址记录 TTL 中的最小值。
func entryResponseTTLs(q, msg *D.Msg) map[string]uint32 {
	return responseTTLs(q, msg, maxEntryTTLSeconds)
}

func responseTTLs(q, msg *D.Msg, limit uint32) map[string]uint32 {
	aliases := make(map[string]*D.CNAME)
	for _, rr := range msg.Answer {
		if cn, ok := rr.(*D.CNAME); ok {
			aliases[strings.ToLower(cn.Hdr.Name)] = cn
		}
	}
	chain := make(map[string]uint32)
	name := strings.ToLower(q.Question[0].Name)
	for {
		if _, seen := chain[name]; seen {
			break
		}
		chain[name] = limit
		cn := aliases[name]
		if cn == nil {
			break
		}
		limit = min(limit, cn.Hdr.Ttl)
		name = strings.ToLower(cn.Target)
	}
	ttls := make(map[string]uint32)
	for _, rr := range msg.Answer {
		h := rr.Header()
		path, ok := chain[strings.ToLower(h.Name)]
		if !ok || h.Rrtype != q.Question[0].Qtype {
			continue
		}
		var ip net.IP
		switch rr := rr.(type) {
		case *D.A:
			ip = rr.A
		case *D.AAAA:
			ip = rr.AAAA
		default:
			continue
		}
		key := ip.String()
		ttl := min(h.Ttl, path)
		if current, found := ttls[key]; !found || ttl < current {
			ttls[key] = ttl
		}
	}
	return ttls
}
