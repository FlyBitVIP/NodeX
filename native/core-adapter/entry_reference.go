package coreadapter

import (
	"context"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// EntryDNSReference 来自同一份配置允许的加密入口上游。与业务 DNS 的原始回答、
// socket 对端分字段返回，核对结果不参与节点拨号，也不会写入业务解析缓存。
type EntryDNSReference struct {
	Addresses []string `json:"addresses"`
	CheckedAt string   `json:"checkedAt"`
	// 双栈诊断可能分别由两个服务器应答，来源随各自的地址一起保存。
	Upstreams map[string]string `json:"upstreams,omitempty"`
}

type entryReferenceLookup struct {
	done    chan struct{}
	started bool
	// 写入后关闭 done，读端通过 done 同步。历史行可以在缓存过期后继续保留当时的结果。
	result  *EntryDNSReference
	expires time.Time
}

type entryReferenceKey struct {
	host string
	kind uint16
}

type entryReferenceState struct {
	mapper    resolver.Enhancer
	ctx       context.Context
	cancel    context.CancelFunc
	upstreams *entryReferenceServers
	mu        sync.Mutex
	rows      map[entryReferenceKey]*entryReferenceLookup
	slots     chan struct{}
}

// 核对只走最终配置允许的加密 DNS，业务 DNS 仍完全由运行中的官方解析器负责。
func newEntryReferenceState(cfg *config.Config) *entryReferenceState {
	if cfg == nil || cfg.DNS == nil || !cfg.DNS.Enable {
		return nil
	}
	d := cfg.DNS
	servers, policies := d.ProxyServerNameserver, d.ProxyServerPolicy
	if len(servers) == 0 {
		// 没有专用节点上游时官方会走普通解析；存在 fallback 过滤时，无法先于实际
		// IP 判断准确复现选路，保留原始观测，避免向不匹配的服务器发起核对。
		if len(d.Fallback) != 0 {
			return nil
		}
		servers, policies = d.NameServer, d.NameServerPolicy
	}
	upstreams := newEntryReferenceServers(servers, policies, mdns.Config{Default: d.DefaultNameserver,
		IPv6: d.IPv6 && cfg.General != nil && cfg.General.IPv6, IPv6Timeout: d.IPv6Timeout, CacheMaxSize: 64})
	if len(upstreams.all) == 0 {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &entryReferenceState{mapper: resolver.NodexDNS().DefaultHostMapper, ctx: ctx, cancel: cancel, upstreams: upstreams, rows: make(map[entryReferenceKey]*entryReferenceLookup), slots: make(chan struct{}, 4)}
}

func (e *Engine) resetEntryReferences(cfg *config.Config) {
	if old := e.entryReferences.Swap(newEntryReferenceState(cfg)); old != nil {
		old.cancel()
		for _, server := range old.upstreams.all {
			server.resolver.ResetConnection()
		}
	}
}

func (e *Engine) scheduleEntryReference(record DNSRecord) *entryReferenceLookup {
	return e.entryReferences.Load().scheduleEntryReference(record)
}

func (state *entryReferenceState) scheduleEntryReference(record DNSRecord) *entryReferenceLookup {
	if state == nil || record.Category != "node" {
		return nil
	}
	families := record.entryMappedFamilies
	if len(families) == 0 {
		_, families = visibleEntryAnswers(record.Answers, state.mapper)
	}
	if len(families) == 0 {
		return nil
	}
	kind := families[0]
	if record.Type != "A" && record.Type != "AAAA" && record.Type != "IP" {
		return nil
	}
	host := strings.ToLower(strings.TrimSuffix(record.Domain, "."))
	if _, err := netip.ParseAddr(host); err == nil || host == "" {
		return nil
	}
	return state.start(entryReferenceKey{host: host, kind: kind})
}

// 同一内核代次、域名、地址族共享核对。不同节点在有界队列中等名额，
// 批量测速时业务解析不等待核对；失败也短暂缓存，避免重复网络请求。
func (s *entryReferenceState) start(key entryReferenceKey) *entryReferenceLookup {
	return s.observeKey(key, true)
}

// 无发起方标记的日志等待同代次、同域名、同地址族的业务解析触发核对。
// 未匹配到业务查询的条目可被淘汰，不产生额外网络请求。
func (s *entryReferenceState) observeKey(key entryReferenceKey, start bool) *entryReferenceLookup {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return nil
	}
	now := time.Now()
	row := s.rows[key]
	if row == nil || !row.expires.IsZero() && !now.Before(row.expires) {
		if row == nil && len(s.rows) >= 128 {
			for previous, item := range s.rows {
				if !item.started || !item.expires.IsZero() {
					delete(s.rows, previous)
					break
				}
			}
			if len(s.rows) >= 128 {
				return nil
			}
		}
		row = &entryReferenceLookup{done: make(chan struct{})}
		s.rows[key] = row
	}
	if !start || row.started {
		return row
	}
	row.started = true
	go func() {
		select {
		case s.slots <- struct{}{}:
		case <-s.ctx.Done():
			close(row.done)
			return
		}
		defer func() { <-s.slots }()
		ctx, cancel := context.WithTimeout(s.ctx, 3*time.Second)
		defer cancel()
		query := new(D.Msg)
		query.SetQuestion(D.Fqdn(key.host), key.kind)
		started := time.Now()
		first, finished := s.upstreams.exchange(ctx, key.host, query)
		reply := <-first
		var result *EntryDNSReference
		ttl := time.Duration(maxEntryTTLSeconds) * time.Second
		if reply.msg != nil && ctx.Err() == nil {
			result, ttl = entryReferenceAnswerWithMapper(query, reply.msg, s.mapper)
			if result != nil {
				result.Upstreams = make(map[string]string, len(result.Addresses))
				for _, addr := range result.Addresses {
					result.Upstreams[addr] = reply.upstream
				}
			}
		}
		s.mu.Lock()
		row.result, row.expires = result, started.Add(ttl)
		close(row.done)
		s.mu.Unlock()
		<-finished // 即使已发布结果，仍在本轮期限内等已发出的其他请求自然结束。
	}()
	return row
}

func entryReferenceAnswer(query, answer *D.Msg) (*EntryDNSReference, time.Duration) {
	return entryReferenceAnswerWithMapper(query, answer, nil)
}

func entryReferenceAnswerWithMapper(query, answer *D.Msg, mapper resolver.Enhancer) (*EntryDNSReference, time.Duration) {
	return entryReferenceAnswerValues(query, answer, mapper, false)
}

func entryReferenceAnswerValues(query, answer *D.Msg, mapper resolver.Enhancer, keepMapped bool) (*EntryDNSReference, time.Duration) {
	const retry = time.Duration(maxEntryTTLSeconds) * time.Second
	if answer == nil || answer.Rcode != D.RcodeSuccess || len(query.Question) != 1 || len(answer.Question) != 1 ||
		!strings.EqualFold(query.Question[0].Name, answer.Question[0].Name) || query.Question[0].Qtype != answer.Question[0].Qtype {
		return nil, retry
	}
	aliases := make(map[string]*D.CNAME)
	for _, rr := range answer.Answer {
		if a, ok := rr.(*D.CNAME); ok {
			aliases[strings.ToLower(a.Hdr.Name)] = a
		}
	}
	name := strings.ToLower(query.Question[0].Name)
	names := make(map[string]bool)
	ttl := maxEntryTTLSeconds
	// 只接受同一应答中从所查询域名可达的 CNAME 和 A，排除不相干的附带地址。
	for !names[name] {
		names[name] = true
		alias := aliases[name]
		if alias == nil {
			break
		}
		ttl = min(ttl, alias.Hdr.Ttl)
		name = strings.ToLower(alias.Target)
	}
	var addresses []string
	seen := make(map[netip.Addr]bool)
	for _, rr := range answer.Answer {
		header := rr.Header()
		if !names[strings.ToLower(header.Name)] || header.Rrtype != query.Question[0].Qtype {
			continue
		}
		var address []byte
		switch a := rr.(type) {
		case *D.A:
			address = a.A
		case *D.AAAA:
			address = a.AAAA
		default:
			continue
		}
		ip, ok := netip.AddrFromSlice(address)
		ip = ip.Unmap()
		if ok && (header.Rrtype == D.TypeA) == ip.Is4() && (keepMapped || !entryMapped(ip, mapper)) && !ip.IsUnspecified() {
			if !seen[ip] {
				seen[ip] = true
				addresses = append(addresses, ip.String())
			}
			ttl = min(ttl, header.Ttl)
		}
	}
	if len(addresses) == 0 {
		return nil, retry
	}
	return &EntryDNSReference{Addresses: addresses, CheckedAt: time.Now().UTC().Format(time.RFC3339Nano)}, time.Duration(ttl) * time.Second
}

func decorateEntryReference(record *DNSRecord) {
	if row := record.referenceLookup; row != nil {
		select {
		case <-row.done:
			record.Reference = row.result
		default:
		}
	}
}

func (e *Engine) addDiagnosisEntryReference(ctx context.Context, host string, step *DiagnosisStep, mappedPeer bool) {
	e.entryReferences.Load().addDiagnosisEntryReference(ctx, host, step, mappedPeer)
}

func (state *entryReferenceState) addDiagnosisEntryReference(ctx context.Context, host string, step *DiagnosisStep, mappedPeer bool) {
	if state == nil {
		return
	}
	_, families := visibleEntryAnswers(step.Addresses, state.mapper)
	if mappedPeer && len(families) == 0 {
		families = []uint16{D.TypeA}
	}
	state.addDiagnosisFamilies(ctx, host, step, families)
}

func (state *entryReferenceState) addDiagnosisFamilies(ctx context.Context, host string, step *DiagnosisStep, families []uint16) {
	if state == nil || len(families) == 0 {
		return
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "" {
		return
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return
	}
	var lookups []*entryReferenceLookup
	for _, family := range families {
		if row := state.start(entryReferenceKey{host: host, kind: family}); row != nil {
			lookups = append(lookups, row)
		}
	}
	for _, row := range lookups {
		// 主请求已超时仍可读取已完成的核对，但不得延长用户给出的诊断超时。
		select {
		case <-row.done:
			step.Reference = mergeEntryReference(step.Reference, row.result)
		default:
			select {
			case <-row.done:
				step.Reference = mergeEntryReference(step.Reference, row.result)
			case <-ctx.Done():
			}
		}
	}
}

// A 与 AAAA 的核对各用本次被隐藏的地址族，避免把 A 答案塞入 AAAA 记录。
func mergeEntryReference(a, b *EntryDNSReference) *EntryDNSReference {
	if a == nil {
		return b
	}
	if b == nil {
		return a
	}
	upstreams := make(map[string]string, len(a.Upstreams)+len(b.Upstreams))
	maps.Copy(upstreams, a.Upstreams)
	maps.Copy(upstreams, b.Upstreams)
	return &EntryDNSReference{Addresses: append(slices.Clone(a.Addresses), b.Addresses...), CheckedAt: max(a.CheckedAt, b.CheckedAt), Upstreams: upstreams}
}
