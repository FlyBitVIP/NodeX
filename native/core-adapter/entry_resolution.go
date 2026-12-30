package coreadapter

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

// Resolution 属于显式诊断查询，同一协议建连通常只需某一地址族且可能复用会话。
type EntryResolution struct {
	Domain      string                   `json:"domain,omitempty"`
	Resolvers   []EntryDNSResolverResult `json:"resolvers,omitempty"`
	Upstreams   map[string][]string      `json:"upstreams,omitempty"`
	TTL         map[string]uint32        `json:"ttl,omitempty"`
	Addresses   []string                 `json:"addresses"`
	Source      string                   `json:"source"`
	FailedTypes []string                 `json:"failedTypes,omitempty"`
}

func entryDNSRoundEvents(round int, step DiagnosisStep, at time.Time) []DiagnosisEvent {
	var events []DiagnosisEvent
	label := func(upstream string) string {
		// 使用与分组结果相同的来源标签，在时间线保留 DoH 路径和端口。
		if scheme, host, ok := strings.Cut(upstream, "://"); ok {
			return strings.ToUpper(scheme) + " " + host
		}
		return upstream
	}
	if step.Resolution != nil {
		for _, resolver := range step.Resolution.Resolvers {
			for _, answer := range resolver.Answers {
				line := fmt.Sprintf("第 %d 轮 DNS · %s", round, label(resolver.Upstream))
				if answer.TTL != nil {
					line += fmt.Sprintf(" · TTL %d 秒", *answer.TTL)
				}
				events = append(events, DiagnosisEvent{At: at.UTC().Format(time.RFC3339Nano), Status: step.Status, Address: answer.Address, Message: line})
			}
		}
	}
	if len(events) > 0 {
		return events
	}
	for _, ip := range step.Addresses {
		line := fmt.Sprintf("第 %d 轮 DNS", round)
		if step.Resolution != nil {
			if labels := step.Resolution.Upstreams[ip]; len(labels) > 0 {
				var names []string
				for _, upstream := range labels {
					names = append(names, label(upstream))
				}
				line += " · " + strings.Join(names, "、")
			}
			if ttl, ok := step.Resolution.TTL[ip]; ok {
				line += fmt.Sprintf(" · TTL %d 秒", ttl)
			}
		}
		events = append(events, DiagnosisEvent{At: at.UTC().Format(time.RFC3339Nano), Status: step.Status, Address: ip, Message: line})
	}
	if len(events) == 0 {
		events = append(events, DiagnosisEvent{At: at.UTC().Format(time.RFC3339Nano), Status: step.Status, Message: fmt.Sprintf("第 %d 轮 DNS：%s", round, step.Message)})
	}
	return events
}

type diagnosticDNSResolver struct {
	resolver resolver.Resolver
	ctx      context.Context
	cancel   context.CancelFunc
}

func newDiagnosticDNSResolver(nodeResolver resolver.Resolver) *diagnosticDNSResolver {
	if nodeResolver == nil {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	// 保留本代执行器为节点实际选定的实例和缓存。另建解析器会重新竞速，
	// 同一域名在诊断中可能只拿到后来另一份更短的 RRset。
	return &diagnosticDNSResolver{resolver: nodeResolver, ctx: ctx, cancel: cancel}
}

func (r *diagnosticDNSResolver) close() {
	if r != nil {
		r.cancel()
	}
}

type diagnosticFamilyResult struct {
	sources   map[string][]string
	ttl       map[string]uint32
	resolvers []EntryDNSResolverResult
	cached    bool
	mapped    bool
	kind      uint16
	ips       []string
	failed    bool
	rcode     string
	duration  time.Duration
}
type diagnosticResolution struct {
	ctx      context.Context
	cancel   func()
	source   string
	upstream string
	host     string
	expected []uint16
	results  chan diagnosticFamilyResult
	start    time.Time
}

func (s *dnsResolverScope) beginDiagnosisQueries(ctx context.Context, e *Engine, host string) *diagnosticResolution {
	if _, err := netip.ParseAddr(host); err == nil || s == nil || e == nil {
		return nil
	}
	e.mu.Lock()
	if e.state != "running" || e.dnsScope.Load() != s {
		e.mu.Unlock()
		return nil
	}
	// 核对 hosts 需在同一配置代次读取官方的通配、别名与 system-hosts 结果。
	// Search 仅访问 hosts 表及系统 hosts 文件，不向 DNS 发起网络查询。
	h, matched := resolver.NodexDNS().DefaultHosts.Search(host, false)
	e.mu.Unlock()
	if !matched && s.diagnostic == nil {
		return nil
	}
	child, cancel := context.WithCancel(ctx)
	// 同一域名可以同时拥有 A 和 AAAA 记录，主动诊断分别查询两族。IPv6 开关
	// 仍由业务解析器和拨号器决定，补查的地址只进入诊断和 DNS 记录。
	q := &diagnosticResolution{
		ctx: child, cancel: cancel, host: host, source: "resolver", start: time.Now(),
		expected: []uint16{D.TypeA, D.TypeAAAA}, results: make(chan diagnosticFamilyResult, 2),
	}
	if matched {
		q.source = "hosts"
		for _, kind := range q.expected {
			r := diagnosticFamilyResult{kind: kind}
			for _, ip := range h.IPs {
				if (kind == D.TypeA) == ip.Unmap().Is4() {
					r.ips = append(r.ips, ip.Unmap().String())
				}
			}
			q.results <- r
		}
		return q
	}
	parent := s.diagnostic
	if s.systemFallback {
		q.upstream = "system"
	}
	dereg := context.AfterFunc(parent.ctx, cancel)
	q.cancel = func() { dereg(); cancel() }
	for _, kind := range q.expected {
		go func() {
			r := diagnosticFamilyResult{kind: kind, failed: true}
			if child.Err() == nil {
				msg := new(D.Msg)
				msg.SetQuestion(D.Fqdn(host), kind)
				var reply *D.Msg
				var err error
				if s.entry != nil {
					var answer entryDNSAnswer
					answer, err = s.entry.exchange(child, msg)
					reply, r.sources, r.cached, r.mapped = answer.msg, answer.sources, answer.cached, answer.mapped
					if len(answer.byResolver) > 0 {
						r.resolvers = answer.byResolver.results(uint32(time.Since(answer.start) / time.Second))
					}
					if reply != nil {
						r.ttl = entryResponseTTLs(msg, reply)
					}
				} else {
					reply, err = exchangeEntryRRSet(child, msg, parent.resolver.ExchangeContext)
				}
				if err == nil && reply != nil {
					r.rcode = D.RcodeToString[reply.Rcode]
					r.failed = reply.Rcode != D.RcodeSuccess && reply.Rcode != D.RcodeNameError
					if answer, _ := entryReferenceAnswerValues(msg, reply, nil, true); answer != nil {
						r.ips = answer.Addresses
						if q.upstream != "" && len(r.resolvers) == 0 {
							// system 仅表示配置使用系统解析。原生 resolver 返回的应答
							// 有 TTL，但不能把它归属给未公开的某台系统 DNS 服务器。
							r.ttl = entryResponseTTLs(msg, reply)
							group := make(diagnosisResolverAnswers)
							for _, ip := range r.ips {
								var ttl *uint32
								if value, ok := r.ttl[ip]; ok {
									ttl = &value
								}
								group.add(diagnosisResolverKey{upstream: q.upstream}, ip, ttl)
							}
							r.resolvers = group.results(0)
						}
						// 任一族命中映射就开始同一代次的原有加密核对，不被另一个慢地址族拖延。
						if s.references != nil && child.Err() == nil {
							if _, mapped := visibleEntryAnswers(r.ips, s.mapper); len(mapped) > 0 {
								s.references.start(entryReferenceKey{host: entryDomainKey(host), kind: kind})
							}
						}
					}
				}
			}
			r.duration = time.Since(q.start)
			q.results <- r
		}()
	}
	return q
}

// 先完成实际节点解析器的 A、AAAA 请求，再把真实 IP 交给下一阶段。
// 独立加密核对只说明额外证据，不能成为本次拨号的输入。
func (s *dnsResolverScope) resolveDiagnosisEntry(ctx context.Context, e *Engine, host string) (DiagnosisStep, []netip.Addr) {
	step := DiagnosisStep{ID: "entry_dns", Status: "error", Message: "节点入口解析器不可用"}
	if ip, err := netip.ParseAddr(host); err == nil {
		if entryMapped(ip, s.hostMapper()) {
			step.EntryAddressUnavailable = true
			step.Message = "配置的入口地址属于映射，未取得真实入口 IP"
			return step, nil
		}
		ip = ip.Unmap()
		step.Status, step.Source, step.Message = "ok", "literal", "节点配置直接指定入口 IP"
		step.Addresses = []string{ip.String()}
		return step, []netip.Addr{ip}
	}
	if host != "" {
		step.Resolution = &EntryResolution{Domain: strings.TrimSuffix(host, "."), Source: "resolver", Addresses: []string{}}
	}
	q := s.beginDiagnosisQueries(ctx, e, host)
	if q == nil {
		return step, nil
	}
	answer, mapped := q.finish(s, e, nil)
	ms := time.Since(q.start).Milliseconds()
	step.Resolution, step.DelayMS, step.Source = answer, &ms, answer.Source
	step.Addresses = answer.Addresses
	for _, sources := range answer.Upstreams {
		for _, source := range sources {
			if !slices.Contains(step.Upstreams, source) {
				step.Upstreams = append(step.Upstreams, source)
			}
		}
	}
	slices.Sort(step.Upstreams)
	if q.upstream != "" {
		step.Upstreams = []string{q.upstream}
	}
	addresses := make([]netip.Addr, 0, len(answer.Addresses))
	for _, value := range answer.Addresses {
		if ip, err := netip.ParseAddr(value); err == nil {
			addresses = append(addresses, ip.Unmap())
		}
	}
	switch {
	case ctx.Err() != nil:
		step.Message = "节点入口 DNS 解析未在诊断期限内完成"
	case len(addresses) > 0:
		step.Status, step.Message = "ok", "已取得节点入口的 A 和 AAAA 查询结果"
		if answer.Source == "hosts" {
			step.Message = "已取得节点入口的 Hosts 地址"
		} else if len(answer.FailedTypes) > 0 {
			step.Message = "已取得部分节点入口 DNS 地址"
		}
	case len(mapped) > 0:
		step.EntryAddressUnavailable = true
		step.Message = "节点入口 DNS 未返回可用于连接的真实 IP"
		s.references.addDiagnosisFamilies(ctx, host, &step, mapped)
	default:
		step.Message = "节点入口 A 和 AAAA 查询未取得可用于连接的 IP"
	}
	return step, addresses
}

func (q *diagnosticResolution) finish(scope *dnsResolverScope, owner *Engine, observed []string) (*EntryResolution, []uint16) {
	if q == nil {
		return nil, nil
	}
	defer q.cancel()
	byType := make(map[uint16]diagnosticFamilyResult, 2)
	for len(byType) < len(q.expected) {
		select {
		case row := <-q.results:
			byType[row.kind] = row
		default:
			select {
			case row := <-q.results:
				byType[row.kind] = row
			case <-q.ctx.Done():
				// 截止时通道中仍可能有已完成的一族应答，先让外层再读一次。
				select {
				case row := <-q.results:
					byType[row.kind] = row
				default:
					goto done
				}
			}
		}
	}
done:
	out := &EntryResolution{Domain: strings.TrimSuffix(q.host, "."), Source: q.source, Addresses: []string{}, Upstreams: make(map[string][]string), TTL: make(map[string]uint32)}
	byResolver := make(diagnosisResolverAnswers)
	var mapped []uint16
	seen := make(map[string]bool)
	dialed := make(map[string]bool, len(observed))
	for _, ip := range observed {
		dialed[ip] = true
	}
	for _, kind := range q.expected {
		row, ok := byType[kind]
		typ := D.Type(kind).String()
		visible, families := visibleEntryAnswers(row.ips, scope.mapper)
		byResolver.mergeVisible(row.resolvers, visible)
		if !ok || row.failed {
			out.FailedTypes = append(out.FailedTypes, typ)
			continue
		}
		if row.mapped && len(visible) == 0 {
			families = append(families, kind)
		}
		for _, ip := range visible {
			if sources := row.sources[ip]; len(sources) > 0 {
				out.Upstreams[ip] = sources
			}
			if ttl, exists := row.ttl[ip]; exists {
				out.TTL[ip] = ttl
			}
			if !seen[ip] {
				out.Addresses = append(out.Addresses, ip)
				seen[ip] = true
			}
		}
		mapped = append(mapped, families...)
		// 系统回退没有常规节点 DNS 历史；保留每一族的完整查询记录。
		// 其他解析器已记录拨号所用的应答，仅当补查发现新地址时再记录一条。
		additional := q.upstream == "system"
		for _, ip := range row.ips {
			if !dialed[ip] {
				additional = true
				break
			}
		}
		if q.source == "resolver" && additional {
			owner.appendDNSRecord(DNSRecord{scope: scope, Source: "diagnosis", Initiator: "node-diagnosis", Domain: strings.TrimSuffix(q.host, "."), Type: typ, Upstream: q.upstream, Upstreams: row.sources, TTL: row.ttl, Cached: row.cached, Answers: row.ips, Rcode: row.rcode, Delay: row.duration.Milliseconds(), Time: q.start.UTC().Format(time.RFC3339Nano)})
		}
	}
	out.Resolvers = byResolver.results(0)
	// 同一策略在拨号和补查时可能得到不同的应答。候选列表保留本次确实
	// 观察到的全部地址，实际拨号明细仍只取 Mihomo 的底层连接事件。
	visible, _ := visibleEntryAnswers(observed, scope.mapper)
	for _, ip := range visible {
		if _, err := netip.ParseAddr(ip); err == nil && !seen[ip] {
			out.Addresses = append(out.Addresses, ip)
			seen[ip] = true
		}
	}
	return out, mapped
}
