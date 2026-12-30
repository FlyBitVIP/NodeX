package coreadapter

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

// DNS Service 实际分配的映射与仅位于地址池范围内的 IP 需要区分。
func allocatedRecordTestFakeIP(t *testing.T, host string) netip.Addr {
	t.Helper()
	query := new(D.Msg)
	query.SetQuestion(D.Fqdn(host), D.TypeA)
	answer, err := resolver.DefaultService.ServeMsg(context.Background(), query)
	if err != nil || len(answer.Answer) == 0 {
		t.Fatalf("未分配受控 FakeIP：%v %v", answer, err)
	}
	ip := netip.MustParseAddr(answer.Answer[0].(*D.A).A.String())
	if !resolver.IsExistFakeIP(ip) {
		t.Fatal("DNS Service 未实际保存映射")
	}
	return ip
}

// 订阅默认启用真实地址反查。显式关闭后，
// Fake IP 地址池仍可提供域名反查。
func TestSubscriptionFakeIPMapping(t *testing.T) {
	for _, tc := range []struct {
		name, setting, address string
		wantMapping            bool
	}{
		{"legacy", "", "192.0.2.71", true},
		{"enabled", "fake-ip-disable-mapping: false", "192.0.2.72", true},
		{"disabled", "fake-ip-disable-mapping: true", "192.0.2.73", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := startFeatureDNS(t, tc.address)
			featureEngine(t, fmt.Sprintf(`dns:
  enable: true
  enhanced-mode: fake-ip
  nameserver: ['%s']
  fake-ip-filter: ['real.example']
  %s
rules: ['MATCH,DIRECT']`, upstream, tc.setting))
			query := new(D.Msg).SetQuestion("real.example.", D.TypeA)
			answer, err := resolver.DefaultService.ServeMsg(t.Context(), query)
			if err != nil || answer == nil || len(answer.Answer) != 1 {
				t.Fatalf("读取本地 DNS 应答失败：%v %v", answer, err)
			}
			if a, ok := answer.Answer[0].(*D.A); !ok || a.A.String() != tc.address {
				t.Fatalf("过滤域名未返回真实地址：%v", answer.Answer)
			}
			host, found := resolver.FindHostByIP(netip.MustParseAddr(tc.address))
			if found != tc.wantMapping || (found && host != "real.example") {
				t.Fatalf("真实地址反查结果为 %q, %v，预期映射存在=%v", host, found, tc.wantMapping)
			}
			fake := allocatedRecordTestFakeIP(t, "virtual.example")
			if host, ok := resolver.FindHostByIP(fake); !ok || host != "virtual.example" {
				t.Fatalf("Fake IP 反查异常：%s -> %q", fake, host)
			}
		})
	}
}

// 可在核心启动后原子设置答案，避免测试先假定 FakeIP 分配顺序或清空全局池。
func recordTestMutableDNS(t *testing.T, address *atomic.Value) string {
	t.Helper()
	connection, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &D.Server{PacketConn: connection, Handler: D.HandlerFunc(func(w D.ResponseWriter, query *D.Msg) {
		answer := new(D.Msg)
		answer.SetReply(query)
		if query.Question[0].Qtype == D.TypeA {
			answer.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP(address.Load().(string))}}
		}
		_ = w.WriteMsg(answer)
	})}
	go server.ActivateAndServe()
	t.Cleanup(func() { _ = server.Shutdown() })
	return connection.LocalAddr().String()
}

func TestSuccessfulNodeDNSInsideUnallocatedFakePoolKeepsActualAnswerAndCache(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer target.Close()
	dns, calls := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
	// 宽地址池包含回环入口，但该地址未分配为映射，记录中应保留它。
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, fake-ip-range: '0.0.0.0/1', nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Loop, type: socks5, server: actual-entry.invalid, port: %d}]\nrules: ['MATCH,DIRECT']", dns, dns, upstream.Port))
	ip := netip.MustParseAddr("127.0.0.1")
	if !resolver.IsFakeIP(ip) || resolver.IsExistFakeIP(ip) {
		t.Fatal("宽范围/未分配 fixture 未建立")
	}
	generation := e.generation
	for attempt := 0; attempt < 2; attempt++ {
		result := featureCall(t, e, "core.delay", map[string]any{"name": "Loop", "url": target.URL, "timeout": 1500})
		if !result.OK {
			t.Fatalf("真实节点测速失败：%+v", result.Error)
		}
	}
	for _, kind := range []string{"A", "AAAA"} {
		row := waitDNSRecord(t, e, "actual-entry.invalid", kind, "upstream")
		if row.Rcode != "" || row.Error != "" || !strings.Contains(row.Upstream, dns) || (kind == "A" && (len(row.Answers) != 1 || row.Answers[0] != "127.0.0.1")) || (kind == "AAAA" && len(row.Answers) != 0) {
			t.Fatal(row)
		}
	}
	waitDNSRecord(t, e, "actual-entry.invalid", "A", "cache")
	_, diagnosis := observeDialEntryDNS(context.Background(), "actual-entry.invalid")
	if diagnosis.Status != "ok" || len(diagnosis.Addresses) != 1 || diagnosis.Addresses[0] != "127.0.0.1" {
		t.Fatalf("诊断错误丢弃真实节点答案：%+v", diagnosis)
	}
	// 有效A命中缓存；没有AAAA的NOERROR应答允许核心按其原缓存策略重新查询。
	if calls.Load() < 2 || calls.Load() > 4 || e.generation != generation {
		t.Fatalf("解析次数/运行代次错误：calls=%d", calls.Load())
	}
}

func TestDNSRecordKeepsObservedWireAnswerDespiteAllocatedMappingCollision(t *testing.T) {
	dns := startFeatureDNS(t, "192.0.2.30")
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, enhanced-mode: fake-ip, nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", dns))
	before := len(e.dnsRecordsCopy())
	ip := allocatedRecordTestFakeIP(t, "owned-mapping.invalid")
	if len(e.dnsRecordsCopy()) != before {
		t.Fatal("DNS Service 的合成映射不应冒充 Resolver 的上游记录")
	}
	query := new(D.Msg)
	query.SetQuestion("owned-mapping.invalid.", D.TypeA)
	answer := new(D.Msg)
	answer.SetReply(query)
	answer.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: ip.AsSlice()}}
	record := dnsObservation{Question: query.Question[0], Msg: answer, Initiator: dnsInitiatorProxy, Upstream: "udp://127.0.0.1:53", Start: time.Now()}
	observed := dnsRecord(record)
	if observed.Error != "" || len(observed.Answers) != 1 || observed.Answers[0] != ip.String() {
		t.Fatalf("已分配映射碰撞改写了原始上游证据：%+v", observed)
	}
	answer.Answer = append(answer.Answer, &D.A{Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP("192.0.2.31")})
	mixed := dnsRecord(record)
	if mixed.Error != "" || len(mixed.Answers) != 2 || mixed.Answers[0] != ip.String() || mixed.Answers[1] != "192.0.2.31" {
		t.Fatalf("一个映射污染整份有效应答：%+v", mixed)
	}
	// 历史已是字符串快照，后续消息对象变更不能改写先前的上游证据。
	answer.Answer[1].(*D.A).A = net.ParseIP("192.0.2.99")
	if mixed.Answers[1] != "192.0.2.31" {
		t.Fatal("记录保留了可变的 DNS Msg")
	}
	_, restored := observeDialEntryDNS(context.Background(), ip.String())
	if restored.Status != "not_applicable" || restored.Source != "literal" || len(restored.Addresses) != 1 || restored.Addresses[0] != ip.String() {
		t.Fatalf("被动观察对字面量入口做了额外恢复/查询：%+v", restored)
	}
}

func TestNodeDNSCollisionWithOtherOrSameHostMappingKeepsRealUDPAnswer(t *testing.T) {
	for _, mappingHost := range []string{"another-host.invalid", "collision-entry.invalid"} {
		t.Run(mappingHost, func(t *testing.T) {
			upstream, _ := startSocksUpstream(t)
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
			defer target.Close()
			var answerIP atomic.Value
			answerIP.Store("127.0.0.1")
			dns := recordTestMutableDNS(t, &answerIP)
			e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, fake-ip-range: '127.0.0.0/8', nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Collide, type: socks5, server: collision-entry.invalid, port: %d}]\nrules: ['MATCH,DIRECT']", dns, dns, upstream.Port))
			ip := allocatedRecordTestFakeIP(t, mappingHost)
			answerIP.Store(ip.String())
			// 该loopback地址在OS上实际提供SOCKS入口；本地映射槽只是碰巧同值。
			listener, err := net.Listen("tcp4", net.JoinHostPort(ip.String(), fmt.Sprint(upstream.Port)))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = listener.Close() })
			go func() {
				for {
					client, err := listener.Accept()
					if err != nil {
						return
					}
					go func() {
						defer client.Close()
						remote, err := net.DialTimeout("tcp4", upstream.String(), time.Second)
						if err != nil {
							return
						}
						defer remote.Close()
						go func() { _, _ = io.Copy(remote, client) }()
						_, _ = io.Copy(client, remote)
					}()
				}
			}()
			generation := e.generation
			for attempt := 0; attempt < 2; attempt++ {
				result := featureCall(t, e, "core.delay", map[string]any{"name": "Collide", "url": target.URL, "timeout": 1500})
				if !result.OK {
					t.Fatalf("真实碰撞入口测速失败：%+v", result.Error)
				}
			}
			addresses, step := observeDialEntryDNS(context.Background(), "collision-entry.invalid")
			if step.Status != "ok" || len(addresses) != 1 || addresses[0] != ip {
				t.Fatalf("映射碰撞盖掉本次实际解析：%+v", step)
			}
			row := waitDNSRecord(t, e, "collision-entry.invalid", "A", "lookup")
			cache := waitDNSRecord(t, e, "collision-entry.invalid", "A", "cache")
			wire := waitDNSRecord(t, e, "collision-entry.invalid", "A", "upstream")
			if len(row.Answers) != 0 || !row.EntryAddressUnavailable || len(cache.Answers) != 0 || len(wire.Answers) != 0 || row.Error != "" || row.Upstream != "" || row.Rcode != "NOERROR" || !cache.Cached || !strings.Contains(wire.Upstream, dns) || generation != e.generation {
				t.Fatalf("观测来源混淆：%+v %+v %+v", row, wire, cache)
			}
		})
	}
}

func TestDiagnosisEntryKeepsNoErrorEmptyAAAAAndDoesNotUseBootstrap(t *testing.T) {
	primary, _ := revisionDNS(t, []string{"192.0.2.41", "192.0.2.42"}, nil, 0)
	bootstrap, bootstrapCalls := revisionDNS(t, []string{"192.0.2.40"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, nameserver: ['%s'], default-nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", primary, bootstrap))
	addresses, step := observeDialEntryDNS(context.Background(), "entry-only-v4.invalid", diagnosisDNSOptions{Config: e.activeConfig, Owner: e})
	if step.Status != "ok" || step.Source != "resolver" || len(addresses) != 2 || bootstrapCalls.Load() != 0 {
		t.Fatalf("入口 A 结果丢失或错误使用 bootstrap：%+v bootstrap=%d", step, bootstrapCalls.Load())
	}
	for _, kind := range []string{"A", "AAAA"} {
		row := waitDNSRecord(t, e, "entry-only-v4.invalid", kind, "upstream")
		if row.Error != "" || row.Rcode != "" || !strings.Contains(row.Upstream, primary) || kind == "A" && len(row.Answers) != 2 || kind == "AAAA" && len(row.Answers) != 0 {
			t.Fatal(row)
		}
	}
	row := waitDNSRecord(t, e, "entry-only-v4.invalid", "A", "lookup")
	if row.Initiator != dnsInitiatorProxy || len(row.Answers) != 2 || row.Upstream != "" {
		t.Fatal(row)
	}
}
