package coreadapter

import (
	"context"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

func TestDNSHistoryPurposeAndCacheFiltersIntersectWithoutChangingAnswers(t *testing.T) {
	for _, clear := range []string{"node", "cache"} {
		t.Run(clear, func(t *testing.T) {
			e := NewEngine()
			if err := e.Initialize(t.TempDir()); err != nil {
				t.Fatal(err)
			}
			rows := []DNSRecord{
				{Domain: "node-live.invalid", Initiator: dnsInitiatorProxy, Answers: []string{"192.0.2.10"}},
				{Domain: "node-cached.invalid", Initiator: dnsInitiatorProxy, Cached: true, Answers: []string{"198.18.2.66", "192.0.2.11"}},
				{Domain: "direct-cached.invalid", Initiator: dnsInitiatorDirect, Cached: true, Answers: []string{"192.0.2.12"}},
				{Domain: "app-cached.invalid", Initiator: dnsInitiatorApp, Cached: true, Answers: []string{"192.0.2.13"}},
			}
			for _, row := range rows {
				e.appendDNSRecord(row)
			}
			nodes, cached := e.filteredDNSRecords("node"), e.filteredDNSRecords("cache")
			if len(nodes) != 2 || len(cached) != 3 || nodes[0].Category != "node" || !nodes[0].Cached || !reflect.DeepEqual(nodes[0].Answers, []string{"192.0.2.11"}) {
				t.Fatalf("缓存命中改变查询用途或原始答案：node=%+v cache=%+v", nodes, cached)
			}
			for _, row := range cached {
				if row.Category == "cache" || !row.Cached {
					t.Fatalf("缓存被当成查询用途：%+v", row)
				}
			}
			removed := e.clearDNSRecords(clear)
			if clear == "node" {
				if removed != 2 || len(e.filteredDNSRecords("node")) != 0 || len(e.filteredDNSRecords("cache")) != 2 {
					t.Fatal("清理节点历史遗漏缓存或误删其他用途")
				}
			} else if removed != 3 || len(e.filteredDNSRecords("cache")) != 0 || len(e.filteredDNSRecords("node")) != 1 {
				t.Fatal("清理缓存历史未按 Cached 标记筛选")
			}
			for _, row := range e.dnsRecordsCopy() {
				found := false
				for _, original := range rows {
					if original.Domain == row.Domain {
						expected := original.Answers
						if original.Initiator == dnsInitiatorProxy {
							expected, _ = visibleEntryAnswers(expected, nil)
						}
						found = reflect.DeepEqual(expected, row.Answers) && original.Initiator == row.Initiator && original.Cached == row.Cached
					}
				}
				if !found {
					t.Fatalf("清理历史改写了保留的原始记录：%+v", row)
				}
			}
		})
	}
}

func TestDNSHistoryPreservesNativeInitiatorsAndDoesNotInventProxyTransport(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	for _, initiator := range []string{dnsInitiatorProxy, dnsInitiatorDirect, dnsInitiatorApp, dnsInitiatorRule, dnsInitiatorOther, "nodex-diagnosis:legacy"} {
		query := new(D.Msg)
		query.SetQuestion("native-initiator.invalid.", D.TypeA)
		notifyDNSObservation(dnsObservation{Question: query.Question[0], Initiator: initiator, Cached: true, Start: time.Now()})
		row := e.dnsRecordsCopy()[0]
		want := "other"
		if initiator == dnsInitiatorProxy {
			want = "node"
		} else if initiator == dnsInitiatorDirect {
			want = "direct"
		}
		if row.Initiator != initiator || row.Category != want || !row.Cached {
			t.Fatalf("记录发起者或用途被猜测改写：%+v", row)
		}
	}
	if len(e.filteredDNSRecords("proxy")) != 0 {
		t.Fatal("把发起者错误推断成DNS代理传输")
	}
}

func TestClearingDNSHistoryDoesNotClearMihomoResolverCacheOrRecordSyntheticService(t *testing.T) {
	address, calls := revisionDNS(t, []string{"192.0.2.81"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("ipv6: false\ndns: {enable: true, ipv6: false, enhanced-mode: fake-ip, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", address, address))
	before := len(e.dnsRecordsCopy())
	allocatedRecordTestFakeIP(t, "synthetic-history.invalid")
	if len(e.dnsRecordsCopy()) != before || calls.Load() != 0 {
		t.Fatal("DNS Service 合成回复被记成上游查询")
	}
	ctx := context.Background()
	lookup := func() {
		t.Helper()
		ips, err := resolver.LookupIPv4WithResolver(ctx, "cached-history.invalid", resolver.ProxyServerHostResolver)
		if err != nil || len(ips) != 1 || ips[0].String() != "192.0.2.81" {
			t.Fatalf("受控解析失败：%v %v", ips, err)
		}
	}
	lookup()
	lookup()
	waitDNSRecord(t, e, "cached-history.invalid", "A", "cache")
	if calls.Load() != 1 || len(e.filteredDNSRecords("node")) != 2 || len(e.filteredDNSRecords("cache")) != 1 {
		t.Fatalf("真实缓存记录用途丢失：%+v calls=%d", e.dnsRecordsCopy(), calls.Load())
	}
	if reply := featureCall(t, e, "dns.clear", map[string]string{"category": "cache"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	lookup()
	waitDNSRecord(t, e, "cached-history.invalid", "A", "cache")
	if calls.Load() != 1 || len(e.filteredDNSRecords("node")) != 3 || len(e.filteredDNSRecords("cache")) != 1 {
		t.Fatalf("清理历史错误清除了实际DNS缓存：%+v calls=%d", e.dnsRecordsCopy(), calls.Load())
	}
}
