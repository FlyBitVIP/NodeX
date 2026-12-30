package coreadapter

import (
	"context"
	"encoding/base64"
	"encoding/pem"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/ca"
	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

type referenceSuffixMatcher string

func (suffix referenceSuffixMatcher) MatchDomain(host string) bool {
	return strings.HasSuffix(host, string(suffix))
}

func TestEntryReferencePolicyPrecedenceAndDeniedGroups(t *testing.T) {
	up := func(name string) []mdns.NameServer {
		return []mdns.NameServer{{Net: "tls", Addr: name + ":853"}}
	}
	servers := newEntryReferenceServers(up("default.test"), []mdns.Policy{
		{Domain: "+.before.test", NameServers: up("wildcard.test")},
		{Domain: "private.before.test", NameServers: []mdns.NameServer{{Net: "udp", Addr: "192.0.2.3:53"}}},
		{Matcher: referenceSuffixMatcher(".matcher.test"), NameServers: up("matcher.test")},
		{Domain: "specific.matcher.test", NameServers: up("lower.test")},
		{Domain: "insecure.test", NameServers: []mdns.NameServer{{Net: "https", Addr: "http://resolver.test/dns-query"}}},
		{Domain: "blocked.test", NameServers: []mdns.NameServer{{Net: "rcode", Addr: "refused"}, up("other.test")[0]}},
	}, mdns.Config{CacheMaxSize: 8})
	for domain, want := range map[string]string{
		"node.before.test": "wildcard.test", "private.before.test": "", "specific.matcher.test": "matcher.test",
		"insecure.test": "", "blocked.test": "", "elsewhere.test": "default.test",
	} {
		got := servers.forDomain(domain)
		if want == "" {
			if len(got) != 0 {
				t.Errorf("%s 不允许向其他 DNS 核对，实际选择了 %v", domain, got)
			}
		} else if len(got) != 1 || got[0].label != "tls://"+want+":853" {
			t.Errorf("%s 未命中期望的 DNS %s：%v", domain, want, got)
		}
	}
}

// 一个快上游返回映射，配置内 DoH 返回两个 A；业务结果和诊断核对值必须可同时追溯。
func TestEntryReferenceUsesConfiguredTrustedDNSAndLeavesMappedAnswerIntact(t *testing.T) {
	var calls atomic.Int32
	endpoint := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		packed, err := base64.RawURLEncoding.DecodeString(r.URL.Query().Get("dns"))
		q := new(D.Msg)
		if err != nil || q.Unpack(packed) != nil || len(q.Question) != 1 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		calls.Add(1)
		m := new(D.Msg)
		m.SetReply(q)
		for _, address := range []string{"192.0.2.10", "192.0.2.11"} {
			m.Answer = append(m.Answer, &D.A{Hdr: D.RR_Header{Name: q.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP(address)})
		}
		data, _ := m.Pack()
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(data)
	}))
	t.Cleanup(endpoint.Close)
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: endpoint.Certificate().Raw})
	if err := ca.AddCertificate(string(cert)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	udp := mdns.NameServer{Net: "udp", Addr: "127.0.0.1:9"}
	secure := mdns.NameServer{Net: "https", Addr: endpoint.URL + "/dns-query"}
	cfg := &config.Config{DNS: &config.DNS{Enable: true, ProxyServerNameserver: []mdns.NameServer{udp, secure},
		ProxyServerPolicy: []mdns.Policy{{Domain: "blocked.test", NameServers: []mdns.NameServer{udp}}}}}
	e := NewEngine()
	e.resetEntryReferences(cfg)
	t.Cleanup(func() { e.resetEntryReferences(nil) })
	record := DNSRecord{Category: "node", Initiator: dnsInitiatorProxy, Domain: "hk.example.test", Type: "A", Answers: []string{"198.18.2.66"}}
	e.appendDNSRecord(record)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	step := DiagnosisStep{Addresses: record.Answers}
	e.addDiagnosisEntryReference(ctx, record.Domain, &step, false)
	rows := e.dnsRecordsCopy()
	want := []string{"192.0.2.10", "192.0.2.11"}
	if step.Reference == nil || !reflect.DeepEqual(step.Reference.Addresses, want) || len(rows) != 1 || rows[0].Reference == nil ||
		!reflect.DeepEqual(rows[0].Reference.Addresses, want) || len(rows[0].Answers) != 0 || !rows[0].EntryAddressUnavailable || calls.Load() != 1 {
		t.Fatalf("诊断/历史需共享配置内加密 DNS 核对，保留原始应答：step=%+v rows=%+v calls=%d", step, rows, calls.Load())
	}
	for _, addr := range want {
		if step.Reference.Upstreams[addr] != secure.Addr || rows[0].Reference.Upstreams[addr] != secure.Addr {
			t.Fatalf("诊断和历史应保留最初返回 %s 的 DoH 地址：%+v", addr, rows[0].Reference)
		}
	}
	// 命中未提供加密上游的专用 policy 时，不能把该域名发往普通 DoH。
	e.addDiagnosisEntryReference(ctx, "blocked.test", &DiagnosisStep{Addresses: record.Answers}, false)
	if calls.Load() != 1 || cfg.DNS.ProxyServerNameserver[0].Net != "udp" || len(cfg.DNS.ProxyServerNameserver) != 2 {
		t.Fatal("跨越 policy 或改写了业务 DNS 配置")
	}
	record.Category = "direct"
	if e.scheduleEntryReference(record) != nil {
		t.Fatal("普通目标查询触发了节点入口核对")
	}
}

// 同一域名由两个本地 DoH 解析，每个地址族返回两个地址。
// 地址归属以实际应答为准，端点标签保留路径并移除访问令牌。
func TestEntryReferenceRetainsActualResponderForEachFamily(t *testing.T) {
	releaseSlow := make(chan struct{})
	allowSlowReply := sync.OnceFunc(func() { close(releaseSlow) })
	defer allowSlowReply()
	slowStarted := make(chan struct{})
	var slowCalls atomic.Int32
	newServer := func(family uint16, records []string) *httptest.Server {
		return httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			q := new(D.Msg)
			buf, err := base64.RawURLEncoding.DecodeString(r.URL.Query().Get("dns"))
			if err != nil || q.Unpack(buf) != nil || len(q.Question) != 1 {
				http.Error(w, "bad query", http.StatusBadRequest)
				return
			}
			m := new(D.Msg)
			m.SetReply(q)
			if q.Question[0].Name == "nodata.entry.test." {
				// A 服务器立即返回 NOERROR 空答案，AAAA 服务器要等核对结束后才响应。
				if family == D.TypeAAAA {
					if slowCalls.Add(1) == 1 {
						close(slowStarted)
					}
					select {
					case <-r.Context().Done():
						return
					case <-releaseSlow:
					}
					rr, _ := D.NewRR("nodata.entry.test. 60 IN A 192.0.2.19")
					m.Answer = append(m.Answer, rr)
				} else {
					select {
					case <-slowStarted:
					case <-r.Context().Done():
						return
					}
				}
			} else if q.Question[0].Qtype != family {
				m.Rcode = D.RcodeServerFailure
			} else {
				for _, text := range records {
					rr, err := D.NewRR(q.Question[0].Name + " 60 IN " + text)
					if err != nil {
						t.Errorf("无效测试应答：%v", err)
						return
					}
					m.Answer = append(m.Answer, rr)
				}
			}
			reply, _ := m.Pack()
			w.Header().Set("Content-Type", "application/dns-message")
			_, _ = w.Write(reply)
		}))
	}
	v4 := newServer(D.TypeA, []string{"A 192.0.2.1", "A 192.0.2.2"})
	v6 := newServer(D.TypeAAAA, []string{"AAAA 2001:db8::1", "AAAA 2001:db8::2"})
	for _, srv := range []*httptest.Server{v4, v6} {
		t.Cleanup(srv.Close)
	}
	t.Cleanup(ca.ResetCertificate)
	for _, srv := range []*httptest.Server{v4, v6} {
		cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
		if err := ca.AddCertificate(string(cert)); err != nil {
			t.Fatal(err)
		}
	}
	v4Endpoint, v6Endpoint := v4.URL+"/resolver/v4", v6.URL+"/resolver/v6"
	e := NewEngine()
	e.resetEntryReferences(&config.Config{DNS: &config.DNS{Enable: true, ProxyServerNameserver: []mdns.NameServer{
		{Net: "https", Addr: v6Endpoint + "?token=fixture6"}, {Net: "https", Addr: v4Endpoint + "?token=fixture4"},
	}}})
	t.Cleanup(func() { e.resetEntryReferences(nil) })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	step := DiagnosisStep{}
	e.entryReferences.Load().addDiagnosisFamilies(ctx, "entry.test", &step, []uint16{D.TypeA, D.TypeAAAA})
	want := map[string]string{"192.0.2.1": v4Endpoint, "192.0.2.2": v4Endpoint, "2001:db8::1": v6Endpoint, "2001:db8::2": v6Endpoint}
	if step.Reference == nil || !reflect.DeepEqual(step.Reference.Upstreams, want) || len(step.Reference.Addresses) != len(want) {
		t.Fatalf("按地址记录实际提供应答的安全端点：%+v", step.Reference)
	}
	q := new(D.Msg)
	q.SetQuestion("nodata.entry.test.", D.TypeA)
	first, finished := e.entryReferences.Load().upstreams.exchange(ctx, "nodata.entry.test", q)
	reply := <-first
	if reply.msg == nil || reply.msg.Rcode != D.RcodeSuccess || len(reply.msg.Answer) != 0 || reply.upstream != v4Endpoint {
		t.Fatalf("首个正常空应答也必须按实际来源返回：%+v", reply)
	}
	select {
	case <-finished:
		t.Fatal("已发出的慢查询应自然结束，不能因另一个上游应答被取消并触发补查")
	default:
	}
	allowSlowReply()
	select {
	case <-finished:
	case <-ctx.Done():
		t.Fatal("正常慢查询未能在限时内收尾")
	}
	if slowCalls.Load() != 1 {
		t.Fatalf("慢上游实际收到 %d 次查询，预期一次", slowCalls.Load())
	}
}

func TestEntryReferenceOnlyAcceptsMatchingAddressChain(t *testing.T) {
	q := new(D.Msg)
	q.SetQuestion("node.test.", D.TypeA)
	m := new(D.Msg)
	m.SetReply(q)
	for _, line := range []string{"alias.test. 80 IN A 192.0.2.10", "node.test. 20 IN CNAME alias.test.",
		"alias.test. 100 IN A 198.18.2.66", "unrelated.test. 1 IN A 1.2.3.4"} {
		rr, err := D.NewRR(line)
		if err != nil {
			t.Fatal(err)
		}
		m.Answer = append(m.Answer, rr)
	}
	ref, ttl := entryReferenceAnswer(q, m)
	if ref == nil || !reflect.DeepEqual(ref.Addresses, []string{"192.0.2.10"}) || ttl != 10*time.Second {
		t.Fatalf("CNAME、映射、无关附带地址或有效期错误：%+v %s", ref, ttl)
	}
	m.Question = []D.Question{{Name: "different.test.", Qtype: D.TypeA, Qclass: D.ClassINET}}
	if ref, _ := entryReferenceAnswer(q, m); ref != nil {
		t.Fatal("采用了其他查询的应答")
	}
}
