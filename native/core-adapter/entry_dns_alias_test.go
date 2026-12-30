package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/metacubex/mihomo/component/resolver"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// 一台实际 UDP DNS 先返回别名，第二次查询才给五条 A。验证查询 API、历史、
// 两种诊断以及正常测速均拿到同一解析器的完整 RRset，缓存尊重别名的短 TTL。
func TestSingleEntryDNSFiveAddressesBehindAlias(t *testing.T) {
	const domain = "one-resolver.test"
	const alias = "five-answers.test."
	addresses := []string{"127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"}
	var aliasA atomic.Int32
	ns := previewDNSFixture(t, "udp", func(w D.ResponseWriter, query *D.Msg) {
		h := query.Question[0]
		reply := new(D.Msg).SetReply(query)
		switch strings.ToLower(h.Name) {
		case domain + ".":
			reply.Answer = append(reply.Answer, &D.CNAME{Hdr: D.RR_Header{Name: h.Name, Rrtype: D.TypeCNAME, Class: D.ClassINET, Ttl: 10}, Target: alias})
		case alias:
			if h.Qtype == D.TypeA {
				aliasA.Add(1)
				for _, address := range addresses {
					reply.Answer = append(reply.Answer, &D.A{Hdr: D.RR_Header{Name: h.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 120}, A: net.ParseIP(address)})
				}
			}
		}
		_ = w.WriteMsg(reply)
	})
	socks, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	config := fmt.Sprintf("tcp-concurrent: true\nipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Alias, type: socks5, server: %s, port: %d}]\nrules: ['MATCH,Alias']", ns, domain, socks.Port)
	for _, mode := range []string{"running", "system", "stopped"} {
		t.Run(mode, func(t *testing.T) {
			var result NodeDiagnosis
			source := "udp://" + ns
			before := aliasA.Load()
			if mode != "stopped" {
				var e *Engine
				if mode == "system" {
					source = "system"
					fixture := mdns.NewResolver(mdns.Config{Main: []mdns.NameServer{{Net: "udp", Addr: ns}}})
					old := resolver.SystemResolver
					resolver.SystemResolver = &observedSystemResolver{Resolver: fixture.Resolver}
					t.Cleanup(func() { resolver.SystemResolver = old; fixture.ResetConnection() })
					e = startDiagnosisWithSystemFallback(t, config)
				} else {
					e = featureEngine(t, config)
				}
				raw, err := e.queryDNS(`{"domain":"one-resolver.test","type":"A"}`)
				if err != nil {
					t.Fatal(err)
				}
				row := raw.(DNSRecord)
				slices.Sort(row.Answers)
				if !slices.Equal(row.Answers, addresses) {
					t.Fatal(row)
				}
				for _, address := range addresses {
					if row.TTL[address] == 0 || row.TTL[address] > 10 || !slices.Equal(row.Upstreams[address], []string{source}) {
						t.Fatalf("DNS %s 来源或有效期错误: %+v", address, row)
					}
				}
				if r := featureCall(t, e, "core.delay", map[string]any{"name": "Alias", "url": target.URL, "timeout": 2400}); !r.OK {
					t.Fatal(r.Error)
				}
				if !slices.ContainsFunc(e.dnsRecordsCopy(), func(row DNSRecord) bool { return row.Domain == domain && row.Type == "A" && len(row.Answers) == 5 }) {
					t.Fatal("历史记录缺少完整解析")
				}
				result = currentRPCDiagnosis(t, e, "Alias", target.URL)
				if sent := aliasA.Load() - before; sent != 1 {
					t.Fatalf("TTL 内未复用完整应答: %d", sent)
				}
			} else {
				e := previewEngine(t)
				if r := featureCall(t, e, "core.previewDelay", previewDelayOptions{Name: "Alias", Config: config, URL: target.URL, Timeout: 2400}); !r.OK {
					t.Fatal(r.Error)
				}
				result = stoppedDiagnosis(t, e, nodeDiagnosisOptions{Name: "Alias", Config: config, URL: target.URL, Timeout: 2400, RequestID: "alias-stopped"})
			}
			if result.Status != "success" || len(result.Steps) < 2 || result.Steps[0].Resolution == nil {
				t.Fatal(result)
			}
			groups := result.Steps[0].Resolution.Resolvers
			if len(groups) != 1 || groups[0].Upstream != source || len(groups[0].Answers) != len(addresses) || len(result.Steps[1].ConnectionAttempts) != len(addresses) {
				t.Fatalf("同一解析器五个入口未全部参与: %+v", result)
			}
			for i, row := range groups[0].Answers {
				if row.Address != addresses[i] || row.TTL == nil || *row.TTL == 0 || *row.TTL > 10 {
					t.Fatal(row)
				}
			}
			t.Logf("一台 DNS %s 返回 %v，TCP 尝试数 %d，实际对端 %s", ns, addresses, len(result.Steps[1].ConnectionAttempts), result.Steps[1].ActualAddress)
		})
	}
}

func TestEntryDNSCNAMECycleEndsWithError(t *testing.T) {
	msg := new(D.Msg)
	msg.SetQuestion("entry.test.", D.TypeA)
	calls := 0
	_, err := exchangeEntryRRSet(context.Background(), msg, func(_ context.Context, q *D.Msg) (*D.Msg, error) {
		calls++
		target := "alias.test."
		if q.Question[0].Name == target {
			target = "entry.test."
		}
		reply := new(D.Msg).SetReply(q)
		reply.Answer = []D.RR{&D.CNAME{Hdr: D.RR_Header{Name: q.Question[0].Name, Rrtype: D.TypeCNAME, Class: D.ClassINET, Ttl: 10}, Target: target}}
		return reply, nil
	})
	if err == nil || calls != 2 {
		t.Fatalf("未在发现别名循环时结束: %v (%d 次)", err, calls)
	}
}
