package coreadapter

import (
	"errors"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
	"go.yaml.in/yaml/v3"
)

type diagnosisDNSTrace struct {
	scope           *dnsResolverScope
	mu              sync.Mutex
	host            string
	upstreams       map[string]bool
	queries, cached int
	addresses       map[netip.Addr]bool
	failures        []string
	delay           int64
	owner           *Engine
	generation      uint64
	started         time.Time
	closed          bool
}

// 诊断只被动观察正式节点解析器的返回值。
var passiveDiagnosisDNSTraces sync.Map

type diagnosisDNSOptions struct {
	Live       *diagnosisRun
	Preview    bool
	ResolveAll bool
	EntryDNS   *DiagnosisStep
	EntryIPs   []netip.Addr
	Scope      *dnsResolverScope
	Reference  *entryReferenceState
	Config     []byte
	Owner      *Engine
}

func originalDiagnosisServer(data []byte, name, fallback string) string {
	var raw map[string]any
	if yaml.Unmarshal(data, &raw) != nil {
		return fallback
	}
	rows, _ := raw["proxies"].([]any)
	providers, _ := raw["proxy-providers"].(map[string]any)
	for _, item := range providers {
		if provider, ok := item.(map[string]any); ok {
			if payload, ok := provider["payload"].([]any); ok {
				rows = append(rows, payload...)
			}
		}
	}
	for _, item := range rows {
		if proxy, ok := item.(map[string]any); ok && proxy["name"] == name {
			if server, ok := proxy["server"].(string); ok && strings.TrimSpace(server) != "" {
				return server
			}
		}
	}
	return fallback
}

func (trace *diagnosisDNSTrace) accept(record dnsObservation) {
	if !strings.EqualFold(strings.TrimSuffix(record.Question.Name, "."), trace.host) || !trace.started.IsZero() && record.Start.Before(trace.started) {
		return
	}
	trace.mu.Lock()
	defer trace.mu.Unlock()
	if trace.closed {
		return
	}
	trace.queries++
	if record.Cached {
		trace.cached++
	}
	if record.Upstream != "" && len(trace.upstreams) < 32 {
		trace.upstreams[redactDNSUpstream(record.Upstream)] = true
	}
	if elapsed := time.Since(record.Start).Milliseconds(); elapsed > trace.delay {
		trace.delay = elapsed
	}
	if record.Err != nil && !errors.Is(record.Err, resolver.ErrIPNotFound) && len(trace.failures) < 8 {
		trace.failures = append(trace.failures, redactLog(record.Err.Error()))
	}
	if record.Msg != nil && record.Msg.Rcode != D.RcodeSuccess && len(trace.failures) < 8 {
		trace.failures = append(trace.failures, "DNS 返回 "+D.RcodeToString[record.Msg.Rcode])
	}
	for _, ip := range record.IPs {
		if ip.IsValid() {
			trace.addresses[ip.Unmap()] = true
		}
	}
	if record.Msg != nil && trace.addresses != nil {
		for _, rr := range record.Msg.Answer {
			var ip netip.Addr
			switch answer := rr.(type) {
			case *D.A:
				ip, _ = netip.AddrFromSlice(answer.A)
			case *D.AAAA:
				ip, _ = netip.AddrFromSlice(answer.AAAA)
			}
			if ip.IsValid() {
				trace.addresses[ip.Unmap()] = true
			}
		}
	}
}

func collectDiagnosisDNS(record dnsObservation) {
	if record.Initiator != dnsInitiatorProxy {
		return
	}
	owner := dnsRecorderOwner.Load()
	passiveDiagnosisDNSTraces.Range(func(_, value any) bool {
		trace := value.(*diagnosisDNSTrace)
		if trace.owner == owner && (record.scope == nil || trace.scope == record.scope) {
			trace.accept(record)
		}
		return true
	})
}

// 只注册观察窗口，不发查询、不修改上下文发起者、DNS 策略或协议实例。
// 同域名存在并发业务和 singleflight，共享记录不能声称是本连接独有结果。
func observeDiagnosisDNS(host string, owner *Engine) func() ([]netip.Addr, DiagnosisStep) {
	if owner == nil {
		owner = dnsRecorderOwner.Load()
	}
	trace := &diagnosisDNSTrace{host: strings.TrimSuffix(host, "."), owner: owner, started: time.Now(), upstreams: map[string]bool{}, addresses: map[netip.Addr]bool{}}
	if owner != nil {
		owner.mu.Lock()
		trace.generation = owner.generation
		trace.scope = owner.dnsScope.Load()
		owner.mu.Unlock()
	}
	ip, literalErr := netip.ParseAddr(host)
	if literalErr != nil && host != "" {
		passiveDiagnosisDNSTraces.Store(trace, trace)
	}
	return func() ([]netip.Addr, DiagnosisStep) {
		passiveDiagnosisDNSTraces.Delete(trace)
		step := DiagnosisStep{ID: "entry_dns", Status: "not_observable", Message: "本次连接未触发可观测的入口 DNS，可能命中 hosts 或复用已有会话；未额外发起查询"}
		if literalErr == nil {
			step.Status, step.Source, step.Message, step.Addresses = "not_applicable", "literal", "节点入口为 IP 字面量，未额外发起 DNS 查询", []string{ip.String()}
			step.AddressWarning = dnsAddressWarning(step.Addresses)
			return []netip.Addr{ip}, step
		}
		if owner == nil {
			return nil, step
		}
		owner.mu.Lock()
		stale := owner.state != "running" || owner.generation != trace.generation || dnsRecorderOwner.Load() != owner
		owner.mu.Unlock()
		if stale {
			step.Message = "诊断期间核心代次已改变，未采用旧窗口的 DNS 观测"
			return nil, step
		}
		trace.mu.Lock()
		defer trace.mu.Unlock()
		trace.closed = true
		if trace.queries == 0 {
			return nil, step
		}
		step.Source = "resolver"
		step.Message = "诊断窗口内同一入口域名的 Mihomo 原生 DNS 观测，可能包含并发业务或共享查询，不代表本连接独占记录"
		delay := trace.delay
		step.DelayMS = &delay
		if trace.cached > 0 && trace.cached == trace.queries {
			cached := true
			step.Cached = &cached
		}
		var addresses []netip.Addr
		for address := range trace.addresses {
			addresses = append(addresses, address)
			step.Addresses = append(step.Addresses, address.String())
		}
		for upstream := range trace.upstreams {
			step.Upstreams = append(step.Upstreams, upstream)
		}
		sort.Strings(step.Addresses)
		sort.Strings(step.Upstreams)
		if len(addresses) > 0 {
			step.Status = "ok"
		} else {
			step.Message += "；未观测到 A/AAAA 地址，不能据此单独判断连接失败"
		}
		if len(trace.failures) > 0 {
			if len(addresses) == 0 {
				step.Status = "error"
			}
			step.Message += "；窗口内解析错误：" + strings.Join(trace.failures, "；")
		}
		step.AddressWarning = dnsAddressWarning(step.Addresses)
		return addresses, step
	}
}
