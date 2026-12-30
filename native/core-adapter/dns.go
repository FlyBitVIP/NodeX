package coreadapter

import (
	"context"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

type DNSRecord struct {
	EntryAddressUnavailable bool `json:"entryAddressUnavailable,omitempty"`
	entryMappedFamilies     []uint16
	scope                   *dnsResolverScope
	Source                  string `json:"source,omitempty"`
	referenceLookup         *entryReferenceLookup
	Reference               *EntryDNSReference  `json:"reference,omitempty"`
	Category                string              `json:"category"`
	Domain                  string              `json:"domain"`
	Type                    string              `json:"type"`
	Initiator               string              `json:"initiator"`
	Upstream                string              `json:"upstream,omitempty"`
	Upstreams               map[string][]string `json:"upstreams,omitempty"`
	TTL                     map[string]uint32   `json:"ttl,omitempty"`
	Cached                  bool                `json:"cached"`
	Answers                 []string            `json:"answers"`
	AddressWarning          string              `json:"addressWarning,omitempty"`
	Rcode                   string              `json:"rcode,omitempty"`
	Error                   string              `json:"error,omitempty"`
	Delay                   int64               `json:"delay"`
	Time                    string              `json:"time"`
}

const (
	dnsInitiatorProxy  = "proxy"
	dnsInitiatorDirect = "direct"
	dnsInitiatorApp    = "app"
	dnsInitiatorRule   = "rule"
	dnsInitiatorOther  = "other"
)

type dnsObservation struct {
	scope               *dnsResolverScope
	Question            D.Question
	Msg                 *D.Msg
	Err                 error
	Initiator, Upstream string
	Cached              bool
	Start               time.Time
	// LookupIP 系列只公开地址列表，不能从成功或空列表推导 wire RCODE。
	IPs []netip.Addr
}

var dnsRecorderOwner atomic.Pointer[Engine]

func installDNSRecorder(e *Engine) { dnsRecorderOwner.Store(e) }

func notifyDNSObservation(record dnsObservation) {
	collectDiagnosisDNS(record)
	if owner := dnsRecorderOwner.Load(); owner != nil {
		owner.appendDNSRecord(dnsRecord(record))
	}
}

func dnsRecord(record dnsObservation) DNSRecord {
	result := DNSRecord{scope: record.scope, Category: dnsCategory(record.Initiator), Domain: strings.TrimSuffix(record.Question.Name, "."), Type: D.Type(record.Question.Qtype).String(), Initiator: record.Initiator,
		Upstream: redactDNSUpstream(record.Upstream), Cached: record.Cached, Answers: []string{}, Delay: time.Since(record.Start).Milliseconds(), Time: record.Start.UTC().Format(time.RFC3339Nano)}
	if record.Msg != nil || record.Initiator == "manual" {
		result.Source = "exchange"
	} else {
		result.Source = "lookup"
	}
	if record.Err != nil {
		result.Error = redactLog(record.Err.Error())
	}
	// Resolver 收到的原始应答可能来自配置目标之外的服务器。
	// 另一层 TUN 可以接管明文 DNS 并返回自己的映射；保留线包，同时标注地址边界。
	if record.Msg != nil {
		result.Rcode = D.RcodeToString[record.Msg.Rcode]
		for _, rr := range record.Msg.Answer {
			switch answer := rr.(type) {
			case *D.A:
				result.Answers = append(result.Answers, answer.A.String())
			case *D.AAAA:
				result.Answers = append(result.Answers, answer.AAAA.String())
			case *D.CNAME:
				result.Answers = append(result.Answers, strings.TrimSuffix(answer.Target, "."))
			default:
				result.Answers = append(result.Answers, strings.TrimSpace(strings.TrimPrefix(rr.String(), rr.Header().String())))
			}
			if rr.Header().Rrtype == D.TypeA || rr.Header().Rrtype == D.TypeAAAA {
				if result.TTL == nil {
					result.TTL = make(map[string]uint32)
				}
				result.TTL[result.Answers[len(result.Answers)-1]] = rr.Header().Ttl
			}
		}
	}
	for _, ip := range record.IPs {
		result.Answers = append(result.Answers, ip.String())
	}
	return result
}

// 仅还原显式传入的内部映射 IP，不过滤上游应答或缓存候选。
// 池范围只表示可分配的地址，即使已分配的 IP 也可能与其他域名的真实地址冲突。
// 地址池记录无法确定外部程序或隧道使用的公网地址。
func isAllocatedFakeIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsValid() && resolver.IsFakeIP(ip) && resolver.IsExistFakeIP(ip)
}

// DNS 上游标签保留协议、主机和端口，便于区分故障来源。
// 带认证信息的地址仅显示主机标签，防止泄露 DoH 凭据。
func redactDNSUpstream(upstream string) string {
	if strings.ContainsAny(upstream, "\r\n\x00") {
		return "[无效DNS上游]"
	}
	if parsed, err := url.Parse(upstream); err == nil && parsed.Scheme != "" && parsed.Host != "" {
		// 未携带用户信息时，可保留脱敏后的 DoH 路径，
		// 用于区分同一服务器上的多个解析端点。
		if parsed.User != nil {
			return parsed.Scheme + "://" + parsed.Host
		}
		return redactLog(upstream)
	}
	if _, _, err := net.SplitHostPort(upstream); err == nil {
		return upstream
	}
	if _, err := netip.ParseAddr(upstream); err == nil {
		return upstream
	}
	if upstream == "system" || upstream == "hosts" || upstream == "" {
		return upstream
	}
	return redactLog(upstream)
}

const dnsHistoryLimit = 500

func (e *Engine) appendDNSRecord(record DNSRecord) DNSRecord {
	// 查询用途由原生发起者决定，缓存命中是独立属性，不能覆盖节点/直连用途。
	record.Category = dnsCategory(record.Initiator)
	scope := record.scope

	record.AddressWarning = "" // 普通域名的 FakeIP 应答属于正常行为。
	visible, families := visibleEntryAnswers(record.Answers, scope.hostMapper())
	entry := record.Category == "node"
	if !entry && scope != nil && (len(families) > 0 || record.Error != "") {
		entry = scope.nodes.has(record.Domain)
	}
	if entry {
		record.Answers = visible
		// 应答元数据同样只保留可展示的入口地址，避免在 JSON 的键中泄露映射。
		record.Upstreams, record.TTL = visibleAnswerMetadata(visible, record.Upstreams, record.TTL)
		record.entryMappedFamilies = families
		record.EntryAddressUnavailable = (record.EntryAddressUnavailable || len(families) > 0) && !hasEntryAddress(visible)
		record.AddressWarning = ""
		record.Error = visibleEntryText(record.Error, scope.hostMapper())
		// 只有业务解析器的真实调用能够启动核对。没有调用标识的全局上游日志
		// 只隐藏已知节点的映射，不能据它跨配置提交新的域名查询。
		if len(families) > 0 {
			if record.Category == "node" {
				if scope != nil {
					record.referenceLookup = scope.references.scheduleEntryReference(record)
				} else if record.Source == "" {
					record.referenceLookup = e.scheduleEntryReference(record)
				}
			} else if scope != nil {
				record.referenceLookup = scope.references.observeKey(entryReferenceKey{host: entryDomainKey(record.Domain), kind: families[0]}, false)
			}
		}
	}
	e.dnsMu.Lock()
	defer e.dnsMu.Unlock()
	if record.scope != nil && e.dnsScope.Load() != record.scope {
		return record
	}
	record.scope = nil
	// 高频 DNS 事件只覆盖最旧的一条，避免每次命中上限都复制整个历史。
	if len(e.dnsRecords) < dnsHistoryLimit {
		e.dnsRecords = append(e.dnsRecords, record)
	} else {
		e.dnsRecords[e.dnsOldest] = record
		e.dnsOldest = (e.dnsOldest + 1) % dnsHistoryLimit
	}
	return record
}

func visibleAnswerMetadata(answers []string, sources map[string][]string, ttl map[string]uint32) (map[string][]string, map[string]uint32) {
	visibleSources := make(map[string][]string)
	visibleTTL := make(map[string]uint32)
	for _, ip := range answers {
		if servers := sources[ip]; len(servers) > 0 {
			visibleSources[ip] = append([]string(nil), servers...)
		}
		if seconds, ok := ttl[ip]; ok {
			visibleTTL[ip] = seconds
		}
	}
	return visibleSources, visibleTTL
}

func dnsCategory(initiator string) string {
	switch initiator {
	case dnsInitiatorProxy, "node-diagnosis", "manual-node":
		return "node"
	case dnsInitiatorDirect:
		return "direct"
	}
	// app/rule/manual 表示发起者，不能据此推断 DNS 实际使用了代理传输。
	return "other"
}

func matchesDNSCategory(record DNSRecord, category string) bool {
	if category == "cache" {
		return record.Cached
	}
	return record.Category == category
}

func dnsFilter(payload string) (string, error) {
	var options struct {
		Category string `json:"category"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return "", err
	}
	if options.Category == "" {
		return "all", nil
	}
	switch options.Category {
	case "all", "direct", "proxy", "node", "cache", "other":
		return options.Category, nil
	}
	return "", failure("INVALID_REQUEST", "不支持的 DNS 分类", false)
}

func (e *Engine) filteredDNSRecords(category string) []DNSRecord {
	rows := e.dnsRecordsCopy()
	if category == "all" {
		return rows
	}
	filtered := []DNSRecord{}
	for _, row := range rows {
		if matchesDNSCategory(row, category) {
			filtered = append(filtered, row)
		}
	}
	return filtered
}

func (e *Engine) clearDNSRecords(category string) int {
	e.dnsMu.Lock()
	defer e.dnsMu.Unlock()
	before := len(e.dnsRecords)
	if category == "all" {
		e.dnsRecords = []DNSRecord{}
	} else {
		kept := make([]DNSRecord, 0, before)
		for i := range e.dnsRecords {
			row := e.dnsRecords[(e.dnsOldest+i)%before]
			if !matchesDNSCategory(row, category) {
				kept = append(kept, row)
			}
		}
		e.dnsRecords = kept
	}
	e.dnsOldest = 0
	return before - len(e.dnsRecords)
}

func (e *Engine) dnsRecordsCopy() []DNSRecord {
	e.dnsMu.Lock()
	result := make([]DNSRecord, len(e.dnsRecords))
	for i := range result {
		result[len(result)-1-i] = e.dnsRecords[(e.dnsOldest+i)%len(result)]
	}
	e.dnsMu.Unlock()
	for i := range result {
		result[i].Answers = append([]string{}, result[i].Answers...)
		decorateEntryReference(&result[i])
	}
	return result
}

func (e *Engine) queryDNS(payload string) (any, error) {
	var options struct {
		Domain  string `json:"domain"`
		Type    string `json:"type"`
		Timeout int    `json:"timeout"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	options.Domain = strings.TrimSpace(options.Domain)
	if _, ok := D.IsDomainName(options.Domain); !ok || len(options.Domain) > 253 || strings.ContainsAny(options.Domain, "\r\n /:@") {
		return nil, failure("INVALID_DOMAIN", "请输入有效域名", false)
	}
	if options.Type == "" {
		options.Type = appDefaults.DNSQueryType
	}
	options.Type = strings.ToUpper(options.Type)
	qtype, ok := map[string]uint16{"A": D.TypeA, "AAAA": D.TypeAAAA, "CNAME": D.TypeCNAME, "MX": D.TypeMX, "TXT": D.TypeTXT, "NS": D.TypeNS}[options.Type]
	if !ok {
		return nil, failure("INVALID_QUERY_TYPE", "仅支持 A、AAAA、CNAME、MX、TXT、NS", false)
	}
	if options.Timeout <= 0 {
		options.Timeout = appDefaults.DNSQueryTimeoutMS
	}
	options.Timeout = min(options.Timeout, appLimits.MaxDNSQueryTimeoutMS)
	e.mu.Lock()
	if e.state != "running" {
		e.mu.Unlock()
		return nil, failure("NOT_RUNNING", "请先连接，使用当前核心的实际 DNS 配置查询", false)
	}
	activeDNS := resolver.NodexDNS()
	r := activeDNS.DefaultResolver
	scope := e.dnsScope.Load()
	entry := scope != nil && (qtype == D.TypeA || qtype == D.TypeAAAA) && scope.nodes.has(options.Domain)
	var entryResolver *entryDNSResolver
	if entry && scope.entry != nil {
		entryResolver = scope.entry.active.Load()
	}
	var hostAnswers []netip.Addr
	if entry {
		if h, ok := activeDNS.DefaultHosts.Search(entryDomainKey(options.Domain), false); ok {
			for _, ip := range h.IPs {
				if (qtype == D.TypeA) == ip.Unmap().Is4() {
					hostAnswers = append(hostAnswers, ip.Unmap())
				}
			}
		}
		if scope.diagnostic != nil {
			r = scope.diagnostic.resolver
		}
	}
	generation := e.generation
	networkRevision := e.networkDNS.revision // 两个网络可能使用相同的 DNS 地址。
	e.mu.Unlock()
	if r == nil && len(hostAnswers) == 0 && entryResolver == nil {
		return nil, failure("DNS_UNAVAILABLE", "当前核心未启用 DNS", false)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(options.Timeout)*time.Millisecond)
	defer cancel()
	// 手动查询订阅入口与真实拨号使用同一策略。普通域名仍使用默认解析器。
	if obs, ok := r.(*observedResolver); ok {
		r = obs.Resolver
	}
	query := new(D.Msg)
	query.SetQuestion(D.Fqdn(options.Domain), qtype)
	started := time.Now()
	observation := dnsObservation{Question: query.Question[0], Initiator: "manual", Start: started}
	var sources map[string][]string
	var onlyMapped bool
	switch {
	case len(hostAnswers) > 0:
		observation.IPs = hostAnswers
		observation.Upstream = "hosts"
	case entryResolver != nil:
		answer, err := entryResolver.exchange(ctx, query)
		observation.Msg, observation.Err, observation.Cached = answer.msg, err, answer.cached
		sources = answer.sources
		onlyMapped = answer.mapped && answer.msg != nil && len(answer.msg.Answer) == 0
	default:
		if entry && scope.systemFallback {
			observation.Msg, observation.Err = exchangeEntryRRSet(ctx, query, r.ExchangeContext)
			observation.Upstream = "system"
		} else {
			observation.Msg, observation.Err = r.ExchangeContext(ctx, query)
		}
	}
	result := dnsRecord(observation)
	result.EntryAddressUnavailable = onlyMapped
	if entry {
		result.Initiator = "manual-node"
		if scope.systemFallback && observation.Msg != nil {
			// CNAME 是通往最终地址的别名，不能作为连接 IP；有效期受整条链约束。
			result.Answers = nil
			result.TTL = entryResponseTTLs(query, observation.Msg)
			sources = make(map[string][]string)
			for _, ip := range entryMessageAddresses(observation.Msg) {
				result.Answers = append(result.Answers, ip.String())
				sources[ip.String()] = []string{"system"}
			}
		}
	}
	result.Upstreams = sources
	result.scope = scope
	// 热切换订阅可能保持同一代内核，但解析器作用域已经更换。与配置切换
	// 串行提交手动结果，既不能写进新历史，也不能把旧结果返回给新页面。
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state != "running" || e.generation != generation || e.dnsScope.Load() != scope || networkRevision != e.networkDNS.revision ||
		(entryResolver != nil && scope.entry.active.Load() != entryResolver) {
		return nil, failure("STALE_OPERATION", "查询期间核心配置已切换，请重试", true)
	}
	result = e.appendDNSRecord(result)
	decorateEntryReference(&result)
	return result, nil
}
