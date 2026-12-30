package coreadapter

import (
	"context"
	"net/netip"
	"strings"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// 在官方解析器的调用边界读取返回值。节点用的 resolver 已由 Mihomo 按最终
// 配置选好，传入原 context 和同一实例，保留 hosts、地址族、缓存和查询合并语义。
type observedResolver struct {
	resolver.Resolver
	owner     *Engine
	scope     *dnsResolverScope
	initiator string
}

// 官方 SystemResolver 在包初始化时创建，后续切换 DNS 配置不会替换它。
// 只安装一次委托。未继承入口诊断上下文的调用仍直接走原解析器。
type observedSystemResolver struct{ resolver.Resolver }

func init() {
	if resolver.SystemResolver != nil {
		resolver.SystemResolver = &observedSystemResolver{Resolver: resolver.SystemResolver}
	}
}

func (r *observedSystemResolver) LookupIPv4(ctx context.Context, host string) ([]netip.Addr, error) {
	return r.observeSystemLookup(ctx, host, "A", r.Resolver.LookupIPv4)
}

func (r *observedSystemResolver) LookupIPv6(ctx context.Context, host string) ([]netip.Addr, error) {
	return r.observeSystemLookup(ctx, host, "AAAA", r.Resolver.LookupIPv6)
}

func (r *observedSystemResolver) LookupIP(ctx context.Context, host string) ([]netip.Addr, error) {
	return r.observeSystemLookup(ctx, host, "A/AAAA", r.Resolver.LookupIP)
}

func (r *observedSystemResolver) observeSystemLookup(ctx context.Context, host, family string, lookup func(context.Context, string) ([]netip.Addr, error)) ([]netip.Addr, error) {
	trace, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace)
	round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound)
	entry := entryDomainKey(host)
	if (trace == nil || trace.host != entry) && (round == nil || round.host != entry) {
		return lookup(ctx, host)
	}
	if trace != nil {
		trace.mu.Lock()
		fallback := !trace.closed && trace.host == entry && trace.scope != nil && trace.scope.systemFallback
		trace.mu.Unlock()
		if !fallback {
			trace = nil
		}
	}
	if trace == nil && (round == nil || round.host != entry) {
		return lookup(ctx, host)
	}
	// 通过同一个系统 resolver 查询记录，和诊断一样补全分包的 CNAME 应答。
	start := time.Now()
	trace = trace.lookup(host, family, "Mihomo 系统 DNS")
	query := func(kind uint16) ([]netip.Addr, error) {
		msg := new(D.Msg)
		msg.SetQuestion(D.Fqdn(host), kind)
		reply, err := exchangeEntryRRSet(ctx, msg, r.Resolver.ExchangeContext)
		ips := entryMessageAddresses(reply)
		if err == nil && len(ips) == 0 {
			err = resolver.ErrIPNotFound
		}
		return ips, err
	}
	var ips []netip.Addr
	var err error
	switch family {
	case "A":
		ips, err = query(D.TypeA)
	case "AAAA":
		ips, err = query(D.TypeAAAA)
	default:
		ips, err = lookupNodeFamilies(ctx, 100*time.Millisecond, query)
	}
	trace.endLookup(start, family, ips, err)
	if round != nil {
		ips = round.candidates(ctx, host, nil, ips)
		if len(ips) == 0 && err == nil {
			err = resolver.ErrIPNotFound
		}
	}
	return ips, err
}

// 每次 Apply 生成独立标识。延迟返回的查询仅使用发起时配置的核对解析器，
// 避免将旧订阅的私有域名发送到新订阅的 DNS。
type dnsResolverScope struct {
	directUsesDefault bool
	entry             *liveEntryDNS
	diagnostic        *diagnosticDNSResolver
	references        *entryReferenceState
	mapper            resolver.Enhancer
	nodes             *entryDomainIndex
	systemFallback    bool
}

func (e *Engine) setDNSResolverScope(scope *dnsResolverScope) {
	e.dnsMu.Lock()
	old := e.dnsScope.Swap(scope)
	e.dnsMu.Unlock()
	if old != nil {
		old.diagnostic.close()
		old.entry.close()
	}
}

func observeCoreResolvers(e *Engine, cfg *config.Config) {
	proxyResolver := resolver.ProxyServerHostResolver
	systemFallback := proxyResolver == nil || !proxyResolver.Invalid()
	if systemFallback {
		proxyResolver = resolver.SystemResolver
	}
	// 上游默认解析器是 Resolvers 值，未配置独立直连 DNS 时，直连用的是它
	// 内嵌的 *Resolver。比较实际实例，不能只比较两个接口值或上游地址字符串。
	main, ok := resolver.DefaultResolver.(mdns.Resolvers)
	scope := &dnsResolverScope{
		directUsesDefault: ok && main.Resolver != nil && resolver.DirectHostResolver == main.Resolver,
		diagnostic:        newDiagnosticDNSResolver(proxyResolver),
		references:        e.entryReferences.Load(),
		mapper:            resolver.DefaultHostMapper,
		nodes:             &entryDomainIndex{static: cfg.Proxies, providers: cfg.Providers},
		systemFallback:    systemFallback,
	}

	if scope.diagnostic != nil && !systemFallback {
		scope.entry = newLiveEntryDNS(scope.diagnostic.ctx, cfg, scope.mapper, e.systemDNS)
	}
	e.setDNSResolverScope(scope)
	directIsDefault := resolver.DirectHostResolver == resolver.DefaultResolver
	wrap := func(r resolver.Resolver, initiator string) resolver.Resolver {
		if r == nil {
			return nil
		}
		return &observedResolver{Resolver: r, owner: e, scope: scope, initiator: initiator}
	}
	resolver.ProxyServerHostResolver = wrap(resolver.ProxyServerHostResolver, dnsInitiatorProxy)
	resolver.DirectHostResolver = wrap(resolver.DirectHostResolver, dnsInitiatorDirect)
	resolver.DefaultResolver = wrap(resolver.DefaultResolver, dnsInitiatorOther)
	// DIRECT UDP 的预解析通过接口相等性判断能否沿用已有目的 IP。
	if directIsDefault {
		resolver.DirectHostResolver = resolver.DefaultResolver
	}
	resolver.NodexPublishDNS()
}

func (r *observedResolver) record(host string, qtype uint16, ips []netip.Addr, err error, start time.Time, cached bool) {
	if dnsRecorderOwner.Load() != r.owner || r.owner.dnsScope.Load() != r.scope {
		return
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return
	}
	notifyDNSObservation(dnsObservation{scope: r.scope, Question: D.Question{Name: D.Fqdn(host), Qtype: qtype, Qclass: D.ClassINET}, Start: start, Err: err, Initiator: r.initiator, IPs: ips, Cached: cached})
}

func (r *observedResolver) LookupIPv4(ctx context.Context, host string) ([]netip.Addr, error) {
	if r.isNodeEntry(host) {
		return r.lookupNodeEntry(ctx, host, D.TypeA)
	}
	start := time.Now()
	trace := beginDialLookup(ctx, r, host, "A")
	ips, err, reused := r.lookupWithRuleDNS(ctx, host, D.TypeA, r.Resolver.LookupIPv4)
	trace.endLookup(start, "A", ips, err)
	r.record(host, D.TypeA, ips, err, start, reused)
	return ips, err
}

func (r *observedResolver) LookupIPv6(ctx context.Context, host string) ([]netip.Addr, error) {
	if r.isNodeEntry(host) {
		return r.lookupNodeEntry(ctx, host, D.TypeAAAA)
	}
	start := time.Now()
	trace := beginDialLookup(ctx, r, host, "AAAA")
	ips, err := r.Resolver.LookupIPv6(ctx, host)
	trace.endLookup(start, "AAAA", ips, err)
	r.record(host, D.TypeAAAA, ips, err, start, false)
	return ips, err
}

func (r *observedResolver) LookupIP(ctx context.Context, host string) ([]netip.Addr, error) {
	if r.isNodeEntry(host) {
		if resolver.DisableIPv6.Load() {
			return r.lookupNodeEntry(ctx, host, D.TypeA)
		}
		return lookupNodeFamilies(ctx, time.Duration(r.scope.entry.config.IPv6Timeout)*time.Millisecond, func(kind uint16) ([]netip.Addr, error) {
			return r.lookupNodeEntry(ctx, host, kind)
		})
	}
	start := time.Now()
	trace := beginDialLookup(ctx, r, host, "A/AAAA")
	ips, err, reused := r.lookupWithRuleDNS(ctx, host, D.TypeANY, r.Resolver.LookupIP)
	trace.endLookup(start, "A/AAAA", ips, err)
	if len(ips) == 0 {
		// 双栈接口只返回一个合并结果，没有足够证据分配到单独的 A 或 AAAA。
		r.record(host, D.TypeANY, nil, err, start, false)
	} else {
		v4, v6 := resolver.SortationAddr(ips)
		if len(v4) > 0 {
			r.record(host, D.TypeA, v4, err, start, reused)
		}
		if len(v6) > 0 {
			r.record(host, D.TypeAAAA, v6, err, start, reused)
		}
	}
	return ips, err
}

func (r *observedResolver) ExchangeContext(ctx context.Context, q *D.Msg) (*D.Msg, error) {
	start := time.Now()
	msg, err := r.Resolver.ExchangeContext(ctx, q)
	if len(q.Question) > 0 && r.owner == dnsRecorderOwner.Load() && r.owner.dnsScope.Load() == r.scope {
		notifyDNSObservation(dnsObservation{scope: r.scope, Question: q.Question[0], Msg: msg, Err: err, Initiator: r.initiator, Start: start})
	}
	return msg, err
}

func (r *observedResolver) isNodeEntry(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	return r.initiator == dnsInitiatorProxy && r.scope.entry != nil && r.scope.nodes.has(host)
}

func (r *observedResolver) lookupNodeEntry(ctx context.Context, host string, kind uint16) ([]netip.Addr, error) {
	start := time.Now()
	trace := beginDialLookup(ctx, r, host, D.Type(kind).String())
	q := new(D.Msg)
	q.SetQuestion(D.Fqdn(host), kind)
	answer, err := r.scope.entry.exchange(ctx, q)
	ips := entryMessageAddresses(answer.msg)
	observation := dnsObservation{scope: r.scope, Question: q.Question[0], Msg: answer.msg, Err: err, Initiator: dnsInitiatorProxy, Cached: answer.cached, Start: start}
	if err == nil && len(ips) == 0 {
		err = resolver.ErrIPNotFound
	}
	trace.endLookup(start, D.Type(kind).String(), ips, err)
	if r.owner == dnsRecorderOwner.Load() && r.scope == r.owner.dnsScope.Load() {
		collectDiagnosisDNS(observation)
		row := dnsRecord(observation)
		row.Source = "lookup"
		if answer.cached {
			row.Source = "cache"
		}
		row.Upstreams = answer.sources
		row.EntryAddressUnavailable = answer.mapped && len(ips) == 0
		r.owner.appendDNSRecord(row)
	}
	if round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound); round != nil {
		ips = round.candidates(ctx, host, r.scope, ips)
		if len(ips) == 0 && err == nil {
			err = resolver.ErrIPNotFound
		}
	}
	return ips, err
}

// 官方内核通过日志公开单个上游的答复和缓存命中。每条事件仅作为独立证据；
// 并行上游可能给不同答案，不能按域名/时间把任一回复配给另一个拨号请求。
func dnsTransportObservation(line string, at time.Time) (DNSRecord, bool) {
	text, ok := strings.CutPrefix(line, "[DNS] ")
	if !ok {
		return DNSRecord{}, false
	}
	text, cached := strings.CutPrefix(text, "cache hit ")
	domain, rest, ok := strings.Cut(text, " --> [")
	if !ok || domain == "" || strings.ContainsAny(domain, " \t\r\n") {
		return DNSRecord{}, false
	}
	addresses, rest, ok := strings.Cut(rest, "] ")
	if !ok {
		return DNSRecord{}, false
	}
	kind, tail, ok := strings.Cut(rest, " ")
	if cached {
		kind = strings.TrimSuffix(kind, ",")
	}
	if !ok || (kind != "A" && kind != "AAAA") {
		return DNSRecord{}, false
	}
	row := DNSRecord{Initiator: dnsInitiatorOther, Domain: domain, Type: kind, Cached: cached, Answers: []string{}, Time: at.UTC().Format(time.RFC3339Nano)}
	if cached {
		row.Source = "cache"
		if !strings.HasPrefix(tail, "expire at ") {
			return DNSRecord{}, false
		}
	} else {
		row.Source = "upstream"
		upstream, ok := strings.CutPrefix(tail, "from ")
		if !ok || upstream == "" {
			return DNSRecord{}, false
		}
		row.Upstream = redactDNSUpstream(upstream)
	}
	for _, value := range strings.Fields(addresses) {
		ip, err := netip.ParseAddr(value)
		if err != nil {
			return DNSRecord{}, false
		}
		row.Answers = append(row.Answers, ip.String())
	}
	return row, true
}
