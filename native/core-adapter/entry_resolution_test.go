package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/profile/cachefile"
	"github.com/metacubex/mihomo/component/resolver"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

func currentRPCDiagnosis(t *testing.T, e *Engine, name, target string) NodeDiagnosis {
	t.Helper()
	id := "entry-test-" + name
	reply := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": name, "url": target, "timeout": 2400, "requestId": id})
	if !reply.OK {
		t.Fatal(reply.Error)
	}
	return readProgress(t, e, id, func(n NodeDiagnosis) bool { return n.Status != "running" })
}

func TestDiagnosisRPCKeepsBothDNSFamiliesWithoutDuplicateHistory(t *testing.T) {
	socks, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	entry, _ := revisionDNS(t, []string{"127.0.0.1"}, []string{"2001:db8::20", "2001:db8::21"}, 0)
	const domain = "supplement.multi.test"
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Probe, type: socks5, server: %s, port: %d, ip-version: ipv4}]\nrules: ['MATCH,DIRECT']", entry, entry, domain, socks.Port))
	result := currentRPCDiagnosis(t, e, "Probe", target.URL)
	if result.Status != "success" || len(result.Steps) < 2 {
		t.Fatal(result)
	}
	s := result.Steps[0]
	want := []string{"127.0.0.1", "2001:db8::20", "2001:db8::21"}
	if s.ID != "entry_dns" || s.Status != "ok" || !slices.Equal(s.Addresses, want) || s.Resolution == nil || !slices.Equal(s.Resolution.Addresses, want) {
		t.Fatal(s)
	}
	counts := map[string]int{}
	for _, row := range e.dnsRecordsCopy() {
		if row.Domain == domain && row.Source == "diagnosis" {
			counts[row.Type]++
		}
	}
	if counts["A"] != 1 || counts["AAAA"] != 1 {
		t.Fatalf("每个地址族的解析结果应单独记录一次：%v", counts)
	}
}

func TestDiagnosisReportsAllEntryIPsEvenWhenIPv6DialingIsDisabled(t *testing.T) {
	socks, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	v6 := []string{"2001:db8::20", "2001:db8::21"}
	entry, _ := revisionDNS(t, []string{"127.0.0.1"}, v6, 0)
	const domain = "disabled-v6.multi.test"
	e := featureEngine(t, fmt.Sprintf("ipv6: false\ndns: {enable: true, ipv6: false, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Probe, type: socks5, server: %s, port: %d}]\nrules: ['MATCH,DIRECT']", entry, entry, domain, socks.Port))
	result := currentRPCDiagnosis(t, e, "Probe", target.URL)
	if result.Status != "success" || len(result.Steps) < 2 {
		t.Fatal(result)
	}
	step := result.Steps[0]
	want := append([]string{"127.0.0.1"}, v6...)
	if !slices.Equal(step.Addresses, want) || step.Resolution == nil || !slices.Equal(step.Resolution.Addresses, want) {
		t.Fatalf("没保留完整入口 DNS 答案：%+v", step)
	}
	row := waitDNSRecord(t, e, domain, "AAAA", "diagnosis")
	if row.Category != "node" || !slices.Equal(row.Answers, v6) {
		t.Fatalf("节点入口记录丢失补查地址：%+v", row)
	}
}

func TestDiagnosisRPCHostsDisplayedBeforeDialWithoutDNS(t *testing.T) {
	entry, calls := revisionDNS(t, nil, nil, 0)
	e := featureEngine(t, fmt.Sprintf("hosts: {edge.hosts.test: ['127.0.0.1','127.0.0.2']}\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Hosts, type: socks5, server: edge.hosts.test, port: 1, ip-version: ipv4}]\nrules: ['MATCH,DIRECT']", entry))
	result := currentRPCDiagnosis(t, e, "Hosts", "http://127.0.0.1:1/")
	if len(result.Steps) < 2 {
		t.Fatal(result)
	}
	s := result.Steps[0]
	if s.ID != "entry_dns" || s.Source != "hosts" || s.Status != "ok" || len(s.Events) != 0 || len(s.Addresses) != 2 || s.Resolution == nil || len(s.Resolution.Addresses) != 2 || result.Steps[1].ID != "entry_connect" || calls.Load() != 0 {
		t.Fatal(result)
	}
}

func startDiagnosisWithSystemFallback(t *testing.T, config string) *Engine {
	t.Helper()
	e := previewEngine(t)
	e.port = freeFeaturePort(t)
	// 原始订阅会补齐内置 DNS，由最终自定义覆写实际关闭它。
	if reply := featureCall(t, e, "core.start", StartOptions{Config: config, CustomOverride: "dns: {enable: false}", Revision: "system-fallback"}); !reply.OK {
		t.Fatalf("启动失败：%+v", reply.Error)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}"); cachefile.Cache().Close() })
	if scope := e.dnsScope.Load(); !scope.systemFallback {
		t.Fatal("测试未使用内置 DNS 关闭后的系统回退路径")
	}
	return e
}

func TestDiagnosisSystemFallbackShowsFiveIPsAndKeepsBothObservedTCPAttempts(t *testing.T) {
	// 本机 DNS 服务模拟系统上游，Mihomo SOCKS 适配器通过系统回退拨号。
	// 诊断结果还应包含未参与 IPv4 拨号的三个 AAAA 地址。
	// WSL 可把 127.0.0.1 的未监听端口交给宿主处理并等待超时，使用其他本地回环地址测试实际拒绝。
	want := []string{"127.0.0.2", "127.0.0.3"}
	wantAttempts := []string{net.JoinHostPort(want[0], "1"), net.JoinHostPort(want[1], "1")}
	v6 := []string{"2001:db8::20", "2001:db8::21", "2001:db8::22"}
	endpoint, queries := revisionDNS(t, want, v6, 0)
	fixture := mdns.NewResolver(mdns.Config{Main: []mdns.NameServer{{Net: "udp", Addr: endpoint}}})
	old := resolver.SystemResolver
	resolver.SystemResolver = &observedSystemResolver{Resolver: fixture.Resolver}
	t.Cleanup(func() { resolver.SystemResolver = old; fixture.ResetConnection() })
	e := startDiagnosisWithSystemFallback(t, "ipv6: false\ntcp-concurrent: true\nproxies: [{name: System, type: socks5, server: system-fallback-node.invalid, port: 1}]\nrules: ['MATCH,DIRECT']")
	const target = "http://target.invalid/"
	for _, check := range []struct {
		result            NodeDiagnosis
		reportsCandidates bool
	}{
		{currentRPCDiagnosis(t, e, "System", target), true},
		{explicitDiagnosis(t, e, "System", target), false},
	} {
		result := check.result
		dns, connect := result.Steps[0], result.Steps[1]
		if check.reportsCandidates {
			if !slices.Equal(dns.Addresses, slices.Concat(want, v6)) || len(dns.Events) != 0 || !slices.Equal(dns.Upstreams, []string{"system"}) {
				t.Fatalf("系统 DNS 阶段结果或者来源错误：%+v", dns)
			}
		} else if !slices.Equal(dns.Addresses, want) || len(dns.Events) < 2 || !strings.Contains(dns.Events[0].Message, "系统 DNS") {
			t.Fatalf("系统 DNS 实际返回的入口丢失：%+v", dns)
		}
		if dns.Resolution == nil || dns.Resolution.Source != "resolver" || !slices.Equal(dns.Resolution.Addresses, slices.Concat(want, v6)) || len(dns.Resolution.FailedTypes) != 0 {
			t.Fatalf("系统 DNS 诊断未保留两个 A 和三个 AAAA：%+v", dns.Resolution)
		}
		if connect.ActualAddress != "" {
			t.Fatalf("未保留两次实际拨号的失败结果：%+v", connect)
		}
		addresses := make([]string, 0, len(want))
		unobserved := make([]string, 0, len(v6))
		for _, attempt := range connect.ConnectionAttempts {
			if attempt.Status == "not_observed" {
				unobserved = append(unobserved, attempt.Address)
				continue
			}
			if attempt.Status != "failed" || attempt.Error == "" {
				t.Fatalf("真实失败被当成未拨号候选：%+v", attempt)
			}
			addresses = append(addresses, attempt.Address)
		}
		slices.Sort(addresses)
		slices.Sort(unobserved)
		if !slices.Equal(addresses, wantAttempts) || check.reportsCandidates && !slices.Equal(unobserved, v6) {
			t.Fatalf("拨号失败地址 %v，未观测到拨号的地址 %v", addresses, unobserved)
		}
	}
	for kind, ips := range map[string][]string{"A": want, "AAAA": v6} {
		row := waitDNSRecord(t, e, "system-fallback-node.invalid", kind, "diagnosis")
		if row.Category != "node" || !slices.Equal(row.Answers, ips) || row.Upstream != "system" {
			t.Fatalf("历史记录遗漏系统 DNS 的 %s 应答或来源：%+v", kind, row)
		}
	}
	if queries.Load() != 2 {
		t.Fatalf("每个地址族应只向上游查询一次，实际查询次数：%d", queries.Load())
	}
}

func TestDiagnosisDisabledDNSKeepsHostsCandidates(t *testing.T) {
	e := startDiagnosisWithSystemFallback(t, "hosts: {edge.hosts.test: ['127.0.0.1','127.0.0.2']}\nproxies: [{name: Hosts, type: socks5, server: edge.hosts.test, port: 1, ip-version: ipv4}]\nrules: ['MATCH,DIRECT']")
	result := explicitDiagnosis(t, e, "Hosts", "http://127.0.0.1:1/")
	step := result.Steps[0]
	if len(step.Events) != 0 || step.Resolution == nil || step.Resolution.Source != "hosts" || !slices.Equal(step.Resolution.Addresses, []string{"127.0.0.1", "127.0.0.2"}) {
		t.Fatalf("关闭 DNS 后遗漏了 Hosts 入口候选：%+v", step)
	}
}

func TestDiagnosisMappedHostsPublishAnEmptyCandidateList(t *testing.T) {
	e := featureEngine(t, "hosts: {mapped.test: 198.18.0.1}\nrules: ['MATCH,DIRECT']")
	var step DiagnosisStep
	_, trace := startDiagnosisDialTrace(context.Background(), "mapped.test", "443", e.dnsScope.Load(), func(s DiagnosisStep) { step = s })
	defer trace.finish(&NodeDiagnosis{Steps: make([]DiagnosisStep, 2)}, nil)
	if step.Resolution == nil || step.Resolution.Addresses == nil || len(step.Resolution.Addresses) != 0 || !step.EntryAddressUnavailable {
		t.Fatal(step)
	}
}

func TestDiagnosisRPCTUICUsesExplicitIPWithoutResolvingServerName(t *testing.T) {
	fixture := newPreviewQUICFixture(t, "tuic")
	dns, calls := revisionDNS(t, nil, nil, 0)
	cfg := strings.Replace(fixture.configuration(dns, "fixture-password"), "server: example.com", "server: example.com, ip: 127.0.0.1", 1)
	e := featureEngine(t, strings.Replace(cfg, "dns: {", "dns: {enable: true, ", 1))
	before := calls.Load()
	result := currentRPCDiagnosis(t, e, "QUIC", "http://target.invalid/generate_204")
	if result.Status != "success" || len(result.Steps) == 0 {
		t.Fatal(result)
	}
	s := result.Steps[0]
	if s.Source != "literal" || len(s.Events) != 0 || !slices.Equal(s.Addresses, []string{"127.0.0.1"}) || s.Resolution != nil || calls.Load() != before {
		t.Fatalf("TUIC 把证书名称当成了拨号入口：%+v，DNS %d → %d", result, before, calls.Load())
	}
}

func TestDiagnosisRPCCompletesDNSBeforeOpeningNewAnyTLSSession(t *testing.T) {
	pin, port, accepted := diagnosisAnyTLSFixture(t)
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"}
	var aCalls atomic.Int32
	aaaaStarted, aaaaReply := make(chan struct{}), make(chan struct{})
	markAAAAStarted := sync.OnceFunc(func() { close(aaaaStarted) })
	releaseAAAA := sync.OnceFunc(func() { close(aaaaReply) })
	server := &D.Server{PacketConn: conn, Handler: D.HandlerFunc(func(writer D.ResponseWriter, request *D.Msg) {
		answer := new(D.Msg)
		answer.SetReply(request)
		question := request.Question[0]
		if question.Qtype == D.TypeA {
			ips := want
			if aCalls.Add(1) > 1 {
				// 同一上游的应答可轮换，五条记录应来自拨号时使用的同一份缓存。
				ips = ips[:1]
			}
			for _, address := range ips {
				answer.Answer = append(answer.Answer, &D.A{Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP(address)})
			}
		} else if question.Qtype == D.TypeAAAA {
			markAAAAStarted()
			<-aaaaReply
		}
		_ = writer.WriteMsg(answer)
	})}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	defer releaseAAAA()
	dns := conn.LocalAddr().String()
	e := featureEngine(t, fmt.Sprintf("tcp-concurrent: true\nipv6: false\ndns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Reused, type: anytls, server: reused.test, port: %d, password: fixture-password, ip-version: ipv4, sni: example.com, fingerprint: '%s'}]\nrules: ['MATCH,DIRECT']", dns, dns, port, pin))
	const target = "http://target.invalid/generate_204"
	if warm := runEntryDiagnosis(t, e, "Reused", target); warm.Status != "success" {
		t.Fatal(warm)
	}
	const id = "entry-dns-then-connect"
	if reply := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "Reused", "url": target, "timeout": 3000, "requestId": id}); !reply.OK {
		t.Fatal(reply.Error)
	}
	select {
	case <-aaaaStarted:
	case <-time.After(time.Second):
		t.Fatal("诊断未发起 AAAA 查询")
	}
	pending := readProgress(t, e, id, func(n NodeDiagnosis) bool { return len(n.Steps) > 0 })
	if len(pending.Steps) != 1 || pending.Steps[0].ID != "entry_dns" || pending.Steps[0].Status != "running" || accepted.Load() != 1 {
		t.Fatalf("DNS 尚未结束时已进入连接阶段：%+v sessions=%d", pending, accepted.Load())
	}
	releaseAAAA()
	result := readProgress(t, e, id, func(n NodeDiagnosis) bool { return n.Status != "running" })
	if accepted.Load() != 2 || aCalls.Load() != 1 || result.Status != "success" || len(result.Steps) < 2 {
		t.Fatalf("应使用正在运行的 A 缓存并单独建立新会话：%+v sessions=%d A=%d", result, accepted.Load(), aCalls.Load())
	}
	step, connect := result.Steps[0], result.Steps[1]
	if step.ID != "entry_dns" || step.Status != "ok" || !slices.Equal(step.Addresses, want) {
		t.Fatal(result)
	}
	endpoint := net.JoinHostPort("127.0.0.1", fmt.Sprint(port))
	if connect.ActualAddress != endpoint || len(connect.ConnectionAttempts) != 5 ||
		!slices.ContainsFunc(connect.ConnectionAttempts, func(a DiagnosisConnectionAttempt) bool {
			return a.Address == endpoint && a.Status == "selected" && a.FirstResponse
		}) {
		t.Fatalf("第二步未报告真实竞速胜者与各入口：%+v", connect)
	}
}

func TestDiagnosisRPCStopsAtDNSWhenOnlyMappedAddressesAreReturned(t *testing.T) {
	dns, _ := revisionDNS(t, []string{"198.18.2.66"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Mapped, type: socks5, server: mapped-only.test, port: 1}]\nrules: ['MATCH,DIRECT']", dns, dns))
	result := currentRPCDiagnosis(t, e, "Mapped", "http://target.invalid/generate_204")
	if result.Status != "error" || len(result.Steps) != 1 {
		t.Fatalf("没有真实入口时不能进入拨号阶段：%+v", result)
	}
	step := result.Steps[0]
	if step.ID != "entry_dns" || step.Status != "error" || !step.EntryAddressUnavailable ||
		step.Resolution == nil || len(step.Resolution.Addresses) != 0 || len(step.Addresses) != 0 {
		t.Fatalf("映射地址被展示或被当作正常的入口解析结果：%+v", step)
	}
}

func explicitDiagnosis(t *testing.T, e *Engine, name, address string) NodeDiagnosis {
	t.Helper()
	reply := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": name, "url": address, "timeout": 1600})
	b, err := json.Marshal(reply.Data)
	if err != nil || !reply.OK {
		t.Fatal(reply.Error, err)
	}
	var result NodeDiagnosis
	if err = json.Unmarshal(b, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestExplicitDiagnosisCollectsEachPolicyAnswerDespiteSlowAAAA(t *testing.T) {
	socks, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	normal, normalCalls := revisionDNS(t, []string{"192.0.2.8"}, nil, 0)
	policy, _ := revisionDNS(t, []string{"127.0.0.1", "127.0.0.2"}, []string{"2001:db8::20", "2001:db8::21", "2001:db8::22"}, 150*time.Millisecond)
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, ipv6-timeout: 5, nameserver: ['%s'], proxy-server-nameserver: ['%s'], proxy-server-nameserver-policy: {'*.multi.test':['%s']}}\nproxies: [{name: Live, type: socks5, server: edge.multi.test, port: %d, ip-version: ipv4},{name: Dead, type: socks5, server: edge.multi.test, port: 1, ip-version: ipv4}]\nrules: ['MATCH,DIRECT']", normal, normal, policy, socks.Port))
	want := []string{"127.0.0.1", "127.0.0.2", "2001:db8::20", "2001:db8::21", "2001:db8::22"}
	for _, name := range []string{"Live", "Dead"} {
		r := explicitDiagnosis(t, e, name, target.URL)
		s := r.Steps[0]
		if (name == "Live") != (r.Status == "success") || s.Resolution == nil || s.Resolution.Source != "resolver" || !slices.Equal(s.Resolution.Addresses, want) || len(s.Resolution.FailedTypes) != 0 || normalCalls.Load() != 0 {
			t.Fatalf("%s %+v", name, r)
		}
		if !slices.Equal(s.Addresses, []string{"127.0.0.1", "127.0.0.2"}) {
			t.Fatalf("补查IPv6冒充本次IPv4连接：%+v", s)
		}
		row := waitDNSRecord(t, e, "edge.multi.test", "AAAA", "diagnosis")
		if row.Category != "node" || row.Rcode != "NOERROR" || !slices.Equal(row.Answers, want[2:]) {
			t.Fatal(row)
		}
	}
}

func TestExplicitDiagnosisKeepsAllHostsWithoutNetworkQueries(t *testing.T) {
	dns, calls := revisionDNS(t, nil, nil, 0)
	e := featureEngine(t, fmt.Sprintf("ipv6: true\nhosts: { '*.hosts.test': ['127.0.0.1','127.0.0.2','::1'] }\ndns: {enable: true, ipv6: true, nameserver: ['%s']}\nproxies: [{name: Dead, type: socks5, server: edge.hosts.test, port: 1, ip-version: ipv4}]\nrules: ['MATCH,DIRECT']", dns))
	r := explicitDiagnosis(t, e, "Dead", "http://127.0.0.1:1/")
	s := r.Steps[0]
	if s.Resolution == nil || s.Resolution.Source != "hosts" || !slices.Equal(s.Resolution.Addresses, []string{"127.0.0.1", "127.0.0.2", "::1"}) || len(s.Addresses) != 0 || calls.Load() != 0 || s.Status != "ok" {
		t.Fatalf("%+v dnsCalls=%d", s, calls.Load())
	}
}

func TestPassiveEntryObservationHasNo256AddressTruncation(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	finish := observeDiagnosisDNS("big-rrset.test", e)
	r := dnsObservation{scope: e.dnsScope.Load(), Initiator: dnsInitiatorProxy, Question: D.Question{Name: "big-rrset.test.", Qtype: D.TypeAAAA}, Start: time.Now()}
	for i := 1; i <= 300; i++ {
		r.IPs = append(r.IPs, netip.MustParseAddr(fmt.Sprintf("2001:db8::%x", i)))
	}
	collectDiagnosisDNS(r)
	_, s := finish()
	if len(s.Addresses) != len(r.IPs) {
		t.Fatal(len(s.Addresses))
	}
}

func TestPartialExplicitResolutionPreservesReadyAOnCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	q := &diagnosticResolution{ctx: ctx, cancel: cancel, host: "partial.test", source: "resolver", expected: []uint16{D.TypeA, D.TypeAAAA}, results: make(chan diagnosticFamilyResult, 2)}
	q.results <- diagnosticFamilyResult{kind: D.TypeA, ips: []string{"192.0.2.10", "192.0.2.11"}, rcode: "NOERROR"}
	cancel()
	resolution, _ := q.finish(&dnsResolverScope{}, NewEngine(), []string{"192.0.2.10", "192.0.2.11"})
	if len(resolution.Addresses) != 2 || !slices.Equal(resolution.FailedTypes, []string{"AAAA"}) {
		t.Fatal(resolution)
	}
}

func TestExplicitResolutionKeepsFiveAddressesFromOverlappingAAnswers(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	q := &diagnosticResolution{ctx: ctx, cancel: cancel, host: "rotating.test", source: "resolver", expected: []uint16{D.TypeA, D.TypeAAAA}, results: make(chan diagnosticFamilyResult, 2)}
	observed := []string{"192.0.2.10", "192.0.2.11"}
	// 连续应答可返回不同地址。第二次 RRset 包含另外三个地址和一个重复地址。
	q.results <- diagnosticFamilyResult{kind: D.TypeA, ips: []string{"192.0.2.11", "192.0.2.12", "192.0.2.13", "192.0.2.14"}, rcode: "NOERROR"}
	q.results <- diagnosticFamilyResult{kind: D.TypeAAAA, rcode: "NOERROR"}
	resolution, _ := q.finish(&dnsResolverScope{}, NewEngine(), observed)
	slices.Sort(resolution.Addresses)
	want := []string{"192.0.2.10", "192.0.2.11", "192.0.2.12", "192.0.2.13", "192.0.2.14"}
	if !slices.Equal(resolution.Addresses, want) {
		t.Fatalf("重叠 DNS 应答遗漏地址或未去重：%+v", resolution)
	}
}

func TestExplicitResolutionKeepsFiveRealIPsFromMixedAAnswer(t *testing.T) {
	const domain = "five-addresses.test"
	want := []string{"192.0.2.10", "192.0.2.11", "192.0.2.12", "192.0.2.13", "192.0.2.14"}
	dns, _ := revisionDNS(t, slices.Concat(want[:2], []string{"198.18.2.66"}, want[2:]), nil, 0)
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, enhanced-mode: fake-ip, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", dns, dns))
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	scope := e.dnsScope.Load()
	// 走运行态配置的 DNS 查询。文档地址和映射地址只作应答数据，不发起连接。
	resolution, _ := scope.beginDiagnosisQueries(ctx, e, domain).finish(scope, e, nil)
	if resolution == nil || !slices.Equal(resolution.Addresses, want) {
		t.Fatalf("单份 DNS 应答应保留全部五个真实地址：%+v", resolution)
	}
	row := waitDNSRecord(t, e, domain, "A", "diagnosis")
	if row.Category != "node" || !slices.Equal(row.Answers, want) || row.EntryAddressUnavailable {
		t.Fatalf("节点入口 DNS 历史遗漏真实地址或保留了映射地址：%+v", row)
	}
}
