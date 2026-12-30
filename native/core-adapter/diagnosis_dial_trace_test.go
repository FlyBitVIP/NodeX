package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/resolver"
)

type dialTraceFixtureResolver struct {
	resolver.Resolver
}

func TestDiagnosisLiteralWithFailedUpperHandshakeKeepsSocketWinner(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	host, port, _ := net.SplitHostPort(listener.Addr().String())
	scope := &dnsResolverScope{}
	ctx, trace := startDiagnosisDialTrace(context.Background(), host, port, scope, nil)
	r := &observedResolver{scope: scope, initiator: dnsInitiatorProxy}
	if beginDialLookup(ctx, r, host, "A") != nil {
		t.Fatal("IP 字面量被记录为 DNS 查询")
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp4", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	trace.confirmStream(conn)
	result := NodeDiagnosis{Steps: []DiagnosisStep{{ID: "entry_dns", Status: "ok", Source: "literal"}, {ID: "entry_connect"}}}
	// 上层协议握手失败，没有 C.Conn 可传，已确认的 TCP 对端仍应保留。
	trace.finish(&result, nil)
	dns, connect := result.Steps[0], result.Steps[1]
	if len(dns.Events) != 0 || dns.Source != "literal" || connect.ActualAddress != listener.Addr().String() || connect.DelayMS == nil || connect.Status != "ok" {
		t.Fatal(result)
	}
}

func TestDiagnosisSocketConfirmationWithoutResolverObservation(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	featureEngine(t, fmt.Sprintf("proxies: [{name: Test, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", upstream.Port))
	_, port, _ := net.SplitHostPort(upstream.String())
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	// 模拟无法从 resolver 独立取得候选；只允许用真实 TCP socket 证实这条地址。
	ctx, trace := startDiagnosisDialTrace(ctx, "unobserved.invalid", port, &dnsResolverScope{}, nil)
	metadata, _ := metadataForURL(target.URL)
	conn, err := allProxies()["Test"].DialContext(ctx, metadata)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if len(trace.connect.Events) != 0 {
		t.Fatal("未取得真实协议流前误认目标地址")
	}
	trace.confirmStream(conn)
	result := NodeDiagnosis{Steps: make([]DiagnosisStep, 2)}
	trace.finish(&result, conn.RemoteAddr())
	if len(result.Steps[0].Addresses) != 0 || result.Steps[1].ActualAddress != upstream.String() || len(result.Steps[1].Events) != 3 {
		t.Fatal(result)
	}
}

func (dialTraceFixtureResolver) Invalid() bool { return true }
func (dialTraceFixtureResolver) LookupIPv4(context.Context, string) ([]netip.Addr, error) {
	return []netip.Addr{netip.MustParseAddr("127.0.0.2"), netip.MustParseAddr("127.0.0.1")}, nil
}

func TestDiagnosisDialTraceUsesActualMihomoSocketAttempts(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	const host = "socket-diagnosis.invalid"
	scope := &dnsResolverScope{}
	r := &observedResolver{Resolver: dialTraceFixtureResolver{}, owner: &Engine{}, scope: scope, initiator: dnsInitiatorProxy}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	var progress []DiagnosisStep
	ctx, trace := startDiagnosisDialTrace(ctx, host, port, scope, func(s DiagnosisStep) { progress = append(progress, s) })
	// 串行拨号先访问未监听的 127.0.0.2，再由 127.0.0.1 接受连接。
	// 两个 socket 均由 Mihomo 拨号器创建。
	old := dialer.GetTcpConcurrent()
	dialer.SetTcpConcurrent(false)
	defer dialer.SetTcpConcurrent(old)
	conn, err := dialer.DialContext(ctx, "tcp4", net.JoinHostPort(host, port), dialer.WithResolver(r))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	result := NodeDiagnosis{Steps: make([]DiagnosisStep, 2)}
	trace.finish(&result, conn.RemoteAddr())
	dns, connect := result.Steps[0], result.Steps[1]
	if len(dns.Addresses) != 2 || len(dns.Events) != 2 || dns.Source != "resolver" {
		t.Fatalf("DNS 观测：%+v", dns)
	}
	if len(connect.Events) != 6 || connect.ActualAddress != listener.Addr().String() || connect.Status != "ok" {
		t.Fatalf("入口观测：%+v", connect)
	}
	if len(progress) != 9 || connect.Events[1].Status != "error" || connect.Events[1].Address != net.JoinHostPort("127.0.0.2", port) || connect.Events[1].DelayMS == nil || connect.Events[3].Address != connect.ActualAddress {
		t.Fatalf("进度或地址错误：%+v", progress)
	}
	rows := connect.ConnectionAttempts
	if len(rows) != 2 || rows[0].Status != "failed" || rows[0].Error == "" || rows[1].Status != "selected" || !rows[1].FirstResponse || rows[1].Address != connect.ActualAddress {
		t.Fatalf("真实拨号的失败和采用结果没有分别记录：%+v", rows)
	}
}

func TestDiagnosisSeparatesFirstResponseSelectionAndUnobservedDNS(t *testing.T) {
	start := time.Now()
	first := netip.MustParseAddrPort("192.0.2.1:443")
	selected := netip.MustParseAddrPort("192.0.2.2:443")
	pending := netip.MustParseAddrPort("192.0.2.3:443")
	failed := netip.MustParseAddrPort("192.0.2.4:443")
	const refused = "连接被拒绝"
	run := &diagnosisRun{}
	_, trace := startDiagnosisDialTrace(context.Background(), "entry.invalid", "443", nil, run.record)
	trace.confirmedPeer = selected
	trace.attempts = []socketAttempt{
		{network: "tcp", address: first, start: start, end: start.Add(10 * time.Millisecond), success: true},
		{network: "tcp", address: selected, start: start.Add(8 * time.Millisecond), end: start.Add(12 * time.Millisecond), success: true},
		{network: "tcp", address: pending, start: start},
		{network: "tcp", address: failed, start: start, end: start.Add(5 * time.Millisecond), failure: refused},
	}
	result := NodeDiagnosis{Status: "success", Steps: []DiagnosisStep{
		{ID: "entry_dns", Status: "ok", Addresses: []string{first.Addr().String()}, Resolution: &EntryResolution{Source: "resolver", Addresses: []string{
			first.Addr().String(), selected.Addr().String(), "2001:db8::9", "198.18.0.3", "alias.invalid.",
		}}}, {ID: "entry_connect"},
	}}
	trace.finish(&result, nil)
	run.complete(result, nil)
	step := run.value.Steps[0]
	rows := step.ConnectionAttempts
	if step.ActualAddress != selected.String() || len(rows) != 5 {
		t.Fatalf("缺少逐地址结果：%+v", step)
	}
	if !rows[0].FirstResponse || rows[0].Status != "discarded" || rows[1].FirstResponse || rows[1].Status != "selected" ||
		rows[2].Status != "discarded" || rows[2].DelayMS != nil || rows[3].Status != "failed" || rows[3].Error != refused ||
		rows[4].Address != "2001:db8::9" || rows[4].Status != "not_observed" {
		t.Fatalf("响应先后、采用、失败和仅解析的地址未正确区分：%+v", rows)
	}
	if rows[0].DelayUS == nil || *rows[0].DelayUS != 10_000 || rows[1].DelayUS == nil || *rows[1].DelayUS != 4_000 ||
		rows[2].DelayUS != nil || rows[2].WaitUS == nil || rows[3].DelayUS == nil || *rows[3].DelayUS != 5_000 ||
		rows[4].DelayUS != nil || rows[4].DelayMS != nil || rows[4].WaitUS != nil {
		t.Fatalf("候选的连接时间应来自各自的起点，未发起候选没有计时：%+v", rows)
	}
}

func TestDiagnosisSubMillisecondTimingAndTimeout(t *testing.T) {
	start := time.Now()
	a := netip.MustParseAddrPort("192.0.2.1:80")
	b := netip.MustParseAddrPort("192.0.2.2:80")
	c := netip.MustParseAddrPort("192.0.2.3:80")
	_, trace := startDiagnosisDialTrace(context.Background(), "one-name.invalid", "80", nil, nil)
	trace.attempts = []socketAttempt{
		{network: "tcp", address: a, start: start, end: start.Add(1420 * time.Microsecond), success: true},
		{network: "tcp", address: b, start: start.Add(130 * time.Microsecond), end: start.Add(1750 * time.Microsecond), success: true},
		{network: "tcp", address: c, start: start.Add(time.Millisecond), end: start.Add(40 * time.Millisecond), timedOut: true, failure: "等待超时"},
	}
	rows := trace.connectionAttempts(a, true)
	if len(rows) != 3 || rows[0].DelayUS == nil || *rows[0].DelayUS != 1420 || rows[1].DelayUS == nil || *rows[1].DelayUS != 1620 ||
		rows[2].DelayMS != nil || rows[2].DelayUS != nil || rows[2].WaitUS == nil || *rows[2].WaitUS != 39_000 {
		t.Fatalf("同一毫秒内完成的独立连接与超时的等待计时错误：%+v", rows)
	}
}

func TestDiagnosisSocketClockStartsAfterProgressIsPublished(t *testing.T) {
	const address = "192.0.2.1:443"
	var published time.Time
	_, trace := startDiagnosisDialTrace(context.Background(), "192.0.2.1", "443", nil, nil)
	trace.report = func(step DiagnosisStep) {
		if step.Status == "running" {
			published = trace.now()
		}
	}
	trace.beginSocket("tcp4", address)
	trace.endSocket("tcp4", address, nil)
	if published.IsZero() || len(trace.attempts) != 1 || trace.attempts[0].start.Before(published) {
		t.Fatalf("上报进度的等待被错误计入真实拨号：%+v", trace.attempts)
	}
}

func TestDiagnosisDialTraceFiltersUpstreamOtherScopeAndMappedAddresses(t *testing.T) {
	const host = "masked.invalid"
	scope := &dnsResolverScope{}
	ctx, trace := startDiagnosisDialTrace(context.Background(), host, "443", scope, nil)
	r := &observedResolver{scope: scope, initiator: dnsInitiatorProxy}
	if beginDialLookup(context.Background(), r, host, "A") != nil || beginDialLookup(ctx, r, "dns-upstream.invalid", "A") != nil ||
		beginDialLookup(ctx, &observedResolver{scope: &dnsResolverScope{}, initiator: dnsInitiatorProxy}, host, "A") != nil {
		t.Fatal("其他上下文的查询污染本次诊断")
	}
	trace.beginSocket("tcp", "127.0.0.1:443")
	beginDialLookup(ctx, r, host, "A").endLookup(time.Now(), "A", []netip.Addr{netip.MustParseAddr("198.18.0.1")}, nil)
	trace.beginSocket("tcp", "198.18.0.1:443")
	trace.endSocket("tcp", "198.18.0.1:443", errors.New("dial tcp 198.18.0.1:443: failed"))
	result := NodeDiagnosis{Steps: make([]DiagnosisStep, 2)}
	trace.finish(&result, nil)
	if !result.Steps[0].EntryAddressUnavailable || result.Steps[1].Status != "error" || len(result.Steps[1].Events) != 2 {
		t.Fatal(result)
	}
	for _, step := range result.Steps {
		for _, e := range step.Events {
			if e.Address != "" || strings.Contains(e.Message, "198.18.") {
				t.Fatalf("出现了映射入口：%+v", e)
			}
		}
	}
}

// 两种官方 QUIC 适配器返回的流并不共享 RemoteAddr 的语义。用真实认证和
// 端到端 HTTP 验证：TUIC 流可返回 QUIC 对端，Hysteria2 的空地址不得用
// DNS 候选或测试目标补成“已连接入口”。
func TestDiagnosisOnlineQUICPhysicalPeerEvidence(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			f := newPreviewQUICFixture(t, kind)
			dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
			config := f.configuration(dns, "fixture-password")
			config = strings.Replace(config, "dns: {", "dns: {enable: true, ", 1)
			e := featureEngine(t, config)
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			run := &diagnosisRun{}
			result := diagnoseProxy(ctx, allProxies()["QUIC"], "http://target.invalid/generate_204", diagnosisDNSOptions{Owner: e, Config: e.activeConfig, Live: run})
			if result.Status != "success" || f.requests.Load() != 1 || len(f.socket.addresses()) == 0 {
				t.Fatalf("QUIC 诊断未触达 fixture：%+v", result)
			}
			step := result.Steps[1]
			want := ""
			if kind == "tuic" {
				want = f.socket.LocalAddr().String()
			}
			if step.ObservedAddress != want || step.ActualAddress != "" && step.ActualAddress != want {
				t.Fatalf("虚假或遗漏的 QUIC 对端：%+v，want %q", step, want)
			}
			t.Logf("UDP fixture %v；协议流对端 %q", f.socket.LocalAddr(), step.ObservedAddress)
		})
	}
}
