package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
	D "github.com/miekg/dns"
)

// Mihomo 拨号解析层触发回调，末端拨号器拦截文档及映射网段的连接。
// DNS 和协议请求均限于本机回环网络。
func observeDialEntryDNS(ctx context.Context, host string, options ...diagnosisDNSOptions) ([]netip.Addr, DiagnosisStep) {
	var owner *Engine
	if len(options) > 0 {
		owner = options[0].Owner
	}
	finish := observeDiagnosisDNS(host, owner)
	ctx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()
	_, _ = dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, "1"), dialer.WithNetDialer(dialer.NetDialerFunc(func(context.Context, string, string) (net.Conn, error) {
		return nil, fmt.Errorf("测试阻止末端网络连接")
	})))
	return finish()
}

func runEntryDiagnosis(t *testing.T, e *Engine, name, address string) NodeDiagnosis {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	return diagnoseProxy(ctx, allProxies()[name], address, diagnosisDNSOptions{Config: e.activeConfig, Owner: e})
}

func TestDiagnosisPassiveDNSFollowsActualNodeIPVersionPolicyAndCache(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	ordinary, ordinaryCalls := revisionDNS(t, []string{"192.0.2.99"}, nil, 0)
	entry, entryCalls := revisionDNS(t, []string{"192.0.2.98"}, nil, 0)
	policy, policyCalls := revisionDNS(t, []string{"127.0.0.1"}, []string{"::1"}, 0)
	bootstrap, bootstrapCalls := revisionDNS(t, []string{"192.0.2.97"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, nameserver: ['%s'], default-nameserver: ['%s'], proxy-server-nameserver: ['%s'], proxy-server-nameserver-policy: {'passive-entry.invalid': ['%s']}}\nproxies: [{name: Passive, type: socks5, server: passive-entry.invalid, port: %d, ip-version: ipv4}]\nrules: ['MATCH,DIRECT']", ordinary, bootstrap, entry, policy, upstream.Port))
	for attempt := 0; attempt < 2; attempt++ {
		result := runEntryDiagnosis(t, e, "Passive", target.URL)
		step := result.Steps[0]
		if result.Status != "success" || step.Status != "ok" || len(step.Addresses) != 1 || step.Addresses[0] != "127.0.0.1" || len(step.Upstreams) != 0 || !strings.Contains(step.Message, "窗口") {
			t.Fatalf("未被动保留实际拨号的 IPv4/入口 policy：%+v", result)
		}
		if (step.Cached != nil && *step.Cached) != (attempt > 0) {
			t.Fatalf("没有报告入口解析器真实的缓存状态：%+v", step)
		}
		if attempt == 0 {
			if row := waitDNSRecord(t, e, "passive-entry.invalid", "A", "upstream"); !strings.Contains(row.Upstream, policy) {
				t.Fatal(row)
			}
		} else {
			waitDNSRecord(t, e, "passive-entry.invalid", "A", "cache")
		}
	}
	if policyCalls.Load() != 1 || ordinaryCalls.Load() != 0 || entryCalls.Load() != 0 || bootstrapCalls.Load() != 0 {
		t.Fatalf("诊断额外补查了地址族或其他DNS：policy=%d ordinary=%d entry=%d bootstrap=%d", policyCalls.Load(), ordinaryCalls.Load(), entryCalls.Load(), bootstrapCalls.Load())
	}
	for _, record := range e.dnsRecordsCopy() {
		if record.Domain == "passive-entry.invalid" && (record.Type != "A" || record.Source == "lookup" && record.Initiator != dnsInitiatorProxy) {
			t.Fatalf("额外查询或改写发起者：%+v", record)
		}
	}
}

func TestDiagnosisPassiveDNSDoesNotQueryForHostsLiteralOrMissingEvents(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	dns, calls := revisionDNS(t, []string{"192.0.2.99"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("hosts: {hosts-entry.invalid: 127.0.0.1}\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Hosts, type: socks5, server: hosts-entry.invalid, port: %d}, {name: Literal, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", dns, upstream.Port, upstream.Port))
	for _, name := range []string{"Hosts", "Literal"} {
		result := runEntryDiagnosis(t, e, name, target.URL)
		step := result.Steps[0]
		if result.Status != "success" || len(step.Upstreams) != 0 || !strings.Contains(step.Message, "未额外") {
			t.Fatalf("无DNS连接被额外查询：%+v", result)
		}
		if name == "Hosts" && (step.Status != "not_observable" || len(step.Addresses) != 0) {
			t.Fatalf("将hosts静态值冒充本次DNS应答：%+v", step)
		}
		if name == "Literal" && (step.Status != "not_applicable" || step.Source != "literal") {
			t.Fatalf("字面量被当作DNS：%+v", step)
		}
	}
	finish := observeDiagnosisDNS("session-entry.invalid", e)
	_, step := finish()
	if step.Status != "not_observable" || len(step.Addresses) != 0 || calls.Load() != 0 {
		t.Fatalf("观察器主动发起了查询：%+v calls=%d", step, calls.Load())
	}
}

func TestDiagnosisPassiveWindowExcludesManualOtherHostsOldEventsAndChangedGeneration(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	finish := observeDiagnosisDNS("window-entry.invalid", e)
	query := new(D.Msg)
	query.SetQuestion("window-entry.invalid.", D.TypeA)
	message := new(D.Msg)
	message.SetReply(query)
	message.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: []byte{127, 0, 0, 1}}}
	base := dnsObservation{Question: query.Question[0], Msg: message, Initiator: dnsInitiatorProxy, Upstream: "udp://127.0.0.1:5353", Start: time.Now()}
	old := base
	old.Start = time.Now().Add(-time.Minute)
	collectDiagnosisDNS(old)
	manual := base
	manual.Initiator = "manual"
	collectDiagnosisDNS(manual)
	other := base
	other.Question.Name = "other.invalid."
	collectDiagnosisDNS(other)
	collectDiagnosisDNS(base)
	_, step := finish()
	if step.Status != "ok" || len(step.Addresses) != 1 || step.Cached != nil && *step.Cached {
		t.Fatalf("未正确限定观测窗口：%+v", step)
	}
	late := observeDiagnosisDNS("window-entry.invalid", e)
	collectDiagnosisDNS(base)
	e.mu.Lock()
	e.generation++
	e.mu.Unlock()
	_, stale := late()
	if stale.Status != "not_observable" || len(stale.Addresses) != 0 {
		t.Fatalf("旧代次观测进入新核心：%+v", stale)
	}
}

func TestDNSRecorderDoesNotRelabelLegacyDiagnosisRequestsAsNodeHistory(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	q := new(D.Msg)
	q.SetQuestion("legacy-diagnosis.invalid.", D.TypeA)
	notifyDNSObservation(dnsObservation{Question: q.Question[0], Initiator: "nodex-diagnosis:legacy", Start: time.Now()})
	rows := e.dnsRecordsCopy()
	if len(rows) != 1 || rows[0].Category != "other" || rows[0].Initiator != "nodex-diagnosis:legacy" {
		t.Fatalf("诊断标记被伪造为节点真实发起：%+v", rows)
	}
}

func TestDiagnosisPassiveHookDoesNotAcquireLifecycleLock(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	finish := observeDiagnosisDNS("lock-entry.invalid", e)
	query := new(D.Msg)
	query.SetQuestion("lock-entry.invalid.", D.TypeA)
	done := make(chan struct{})
	e.mu.Lock()
	go func() {
		notifyDNSObservation(dnsObservation{Question: query.Question[0], Initiator: dnsInitiatorProxy, Start: time.Now()})
		close(done)
	}()
	blocked := false
	select {
	case <-done:
	case <-time.After(200 * time.Millisecond):
		blocked = true
	}
	e.mu.Unlock()
	<-done
	finish()
	if blocked {
		t.Fatal("DNS回调等待生命周期锁，配置应用时存在死锁风险")
	}
}

func TestDiagnosisPassiveDNSKeepsRcodeFailuresButNotEmptyNoErrorAnswers(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	for _, rcode := range []int{D.RcodeSuccess, D.RcodeNameError, D.RcodeServerFailure} {
		finish := observeDiagnosisDNS("rcode-entry.invalid", e)
		query := new(D.Msg)
		query.SetQuestion("rcode-entry.invalid.", D.TypeAAAA)
		answer := new(D.Msg)
		answer.SetRcode(query, rcode)
		collectDiagnosisDNS(dnsObservation{Question: query.Question[0], Msg: answer, Initiator: dnsInitiatorProxy, Start: time.Now()})
		_, step := finish()
		if rcode == D.RcodeSuccess {
			if step.Status != "not_observable" || strings.Contains(step.Message, "解析错误") {
				t.Fatalf("合法空 AAAA 被当作失败：%+v", step)
			}
		} else if step.Status != "error" || !strings.Contains(step.Message, D.RcodeToString[rcode]) {
			t.Fatalf("丢失真实 RCODE：%+v", step)
		}
	}
}

func TestDNSUpstreamKeepsEndpointButNeverCredentialsOrDoHTokens(t *testing.T) {
	if actual := redactDNSUpstream("udp://127.0.0.1:5353"); actual != "udp://127.0.0.1:5353" {
		t.Fatal(actual)
	}
	if actual := redactDNSUpstream("https://resolver.example:443/dns-query?key=abc"); actual != "https://resolver.example:443/dns-query" {
		t.Fatal(actual)
	}
	if actual := redactDNSUpstream("https://account:password@resolver.example/private-token?key=secret#Other"); actual != "https://resolver.example" {
		t.Fatal(actual)
	}
}
