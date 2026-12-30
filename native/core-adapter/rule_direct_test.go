package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	D "github.com/miekg/dns"
	"golang.org/x/net/proxy"
)

func TestRuleDirectAnswerIsolation(t *testing.T) {
	const host = "one.example.invalid"
	scope := &dnsResolverScope{directUsesDefault: true}
	rule := &observedResolver{scope: scope, initiator: dnsInitiatorOther}
	direct := &observedResolver{scope: scope, initiator: dnsInitiatorDirect}
	want := []netip.Addr{netip.MustParseAddr("192.0.2.1"), netip.MustParseAddr("192.0.2.2"), netip.MustParseAddr("2001:db8::1")}
	fresh := func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("192.0.2.3")}, nil
	}
	resolve := func() context.Context {
		t.Helper()
		ctx := rule.NodexWithRuleDNS(t.Context(), host)
		ips, _, _ := rule.lookupWithRuleDNS(ctx, host, D.TypeANY, func(context.Context, string) ([]netip.Addr, error) {
			return slices.Clone(want), nil
		})
		ips[0] = netip.Addr{} // 规则阶段的地址切片不能影响直连候选。
		return ctx
	}
	check := func(ctx context.Context, r *observedResolver, name string, family uint16, expect bool) {
		t.Helper()
		ips, err, reused := r.lookupWithRuleDNS(ctx, name, family, fresh)
		if err != nil || reused != expect || reused != slices.Equal(ips, want) {
			t.Fatalf("复用目标 %s, 类型 %d, 预期 %v, 实际 %v, %v, %v", name, family, expect, reused, ips, err)
		}
	}
	ctx := resolve()
	check(ctx, direct, "other.example.invalid", D.TypeANY, false)
	check(ctx, &observedResolver{scope: scope, initiator: dnsInitiatorProxy}, host, D.TypeANY, false)
	check(ctx, &observedResolver{scope: &dnsResolverScope{}, initiator: dnsInitiatorDirect}, host, D.TypeANY, false)
	check(ctx, direct, host, D.TypeANY, true)
	check(ctx, direct, host, D.TypeANY, false)
	check(t.Context(), direct, host, D.TypeANY, false)
	check(resolve(), direct, host, D.TypeA, false)
	changed := resolve()
	changed.Value(ruleDNSKey{}).(*ruleDNSLookup).network = "old-network"
	check(changed, direct, host, D.TypeANY, false)
	cancelled, cancel := context.WithCancel(resolve())
	cancel()
	check(cancelled, direct, host, D.TypeANY, false)
	failed := rule.NodexWithRuleDNS(t.Context(), host)
	_, _, _ = rule.lookupWithRuleDNS(failed, host, D.TypeANY, func(context.Context, string) ([]netip.Addr, error) {
		return want, context.DeadlineExceeded
	})
	check(failed, direct, host, D.TypeANY, false)
}

// 使用真实的 DNS、规则引擎、DIRECT 和回显服务器。TTL 为零时上游不会缓存，
// 从而能区分一次连接里的重复查询和下一条连接应该做的新查询。
func TestRuleDirectLookup(t *testing.T) {
	const domain = "DOMAIN-SUFFIX,example.invalid,DIRECT"
	const ipRule = "IP-CIDR,192.0.2.0/24,REJECT"
	for _, tc := range []struct {
		name, first, second  string
		fake, separate, dual bool
		wantMain             int32
	}{
		{"SOCKS", ipRule, domain, false, false, false, 1},
		{"FakeIP", ipRule, domain, true, false, false, 1},
		{"FakeIPDualStack", ipRule, domain, true, false, true, 1},
		{"SeparateDNS", ipRule, domain, true, true, false, 1},
		{"DomainFirst", domain, ipRule, true, true, false, 0},
		{"NoResolve", ipRule + ",no-resolve", domain, true, true, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var a, aaaa atomic.Int32
			mainDNS := previewDNSFixture(t, "udp", func(w D.ResponseWriter, m *D.Msg) {
				q := m.Question[0]
				r := new(D.Msg).SetReply(m)
				if q.Qtype == D.TypeA {
					a.Add(1)
					ip := "127.0.0.1"
					if tc.separate {
						ip = "127.0.0.2"
					}
					r.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: q.Name, Rrtype: D.TypeA, Class: D.ClassINET}, A: net.ParseIP(ip)}}
				} else if q.Qtype == D.TypeAAAA {
					aaaa.Add(1)
				}
				time.Sleep(80 * time.Millisecond)
				_ = w.WriteMsg(r)
			})
			direct := ""
			if tc.separate {
				direct = fmt.Sprintf("  direct-nameserver: ['%s']", startFeatureDNS(t, "127.0.0.1"))
			}
			e := featureEngine(t, fmt.Sprintf("ipv6: %t\ndns:\n  enhanced-mode: fake-ip\n  nameserver: ['%s']\n%s\nrules: ['%s', '%s', 'MATCH,REJECT']\n",
				tc.dual, mainDNS, direct, tc.first, tc.second))
			echo := startEcho(t)
			dialer, err := proxy.SOCKS5("tcp", fmt.Sprintf("127.0.0.1:%d", e.port), nil, &net.Dialer{Timeout: 3 * time.Second})
			if err != nil {
				t.Fatal(err)
			}
			host := "www.example.invalid"
			if tc.fake {
				host = allocatedRecordTestFakeIP(t, host).String()
			}
			start := time.Now()
			conn, err := dialer.Dial("tcp", fmt.Sprintf("%s:%d", host, echo.Port))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			assertEcho(t, conn, "rule direct")
			t.Logf("首包往返 %s, 主解析器 A=%d AAAA=%d", time.Since(start), a.Load(), aaaa.Load())
			if a.Load() != tc.wantMain || tc.dual && aaaa.Load() != 1 {
				t.Errorf("一次直连的规则 DNS 查询次数异常，预期 A=%d，实际 A=%d AAAA=%d", tc.wantMain, a.Load(), aaaa.Load())
			}
		})
	}
}
