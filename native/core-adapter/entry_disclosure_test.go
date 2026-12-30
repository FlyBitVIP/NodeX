package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

// 用正式 Service 分配自定义 v4/v6 FakeIP。相同的上游包分别用于普通域名、静态节点
// 和代理集合节点，覆盖全部/缓存两种显示路径，也验证合法内网地址和 NXDOMAIN 不受影响。
func TestEntryDNSDisclosureByDomainAndAddressFamily(t *testing.T) {
	e := featureEngine(t, "ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, fake-ip-range: 10.203.0.1/24, fake-ip-range6: 'fd90:abcd::1/112', nameserver: ['127.0.0.1:59993']}\nproxies: [{name: Static, type: socks5, server: entry.test, port: 443}]\nproxy-providers: {Extra: {type: inline, payload: [{name: ProviderNode, type: socks5, server: provider-entry.test, port: 443}]}}\nrules: ['MATCH,DIRECT']")
	scope := e.dnsScope.Load()
	for _, kind := range []uint16{D.TypeA, D.TypeAAAA} {
		query := new(D.Msg)
		query.SetQuestion("allocate-mapping.test.", kind)
		answer, err := resolver.DefaultService.ServeMsg(context.Background(), query)
		if err != nil || len(answer.Answer) != 1 {
			t.Fatalf("创建映射失败 %v %v", answer, err)
		}
		var ip string
		switch rr := answer.Answer[0].(type) {
		case *D.A:
			ip = rr.A.String()
		case *D.AAAA:
			ip = rr.AAAA.String()
		default:
			t.Fatal(rr)
		}
		for _, host := range []string{"entry.test", "provider-entry.test", "ordinary.test"} {
			e.appendDNSRecord(DNSRecord{scope: scope, Source: "cache", Initiator: dnsInitiatorOther, Domain: host, Type: D.Type(kind).String(), Answers: []string{ip}, Cached: true, Error: "dial tcp " + netip.AddrPortFrom(netip.MustParseAddr(ip), 443).String() + ": i/o timeout"})
			for _, filter := range []string{"all", "cache", "other"} {
				row := e.filteredDNSRecords(filter)[0]
				data, _ := json.Marshal(row)
				if host == "ordinary.test" {
					if len(row.Answers) != 1 || row.Answers[0] != ip || row.EntryAddressUnavailable {
						t.Fatalf("误改普通域名：%s", data)
					}
				} else if strings.Contains(string(data), ip) || !row.EntryAddressUnavailable || len(row.Answers) != 0 || row.Category != "other" {
					t.Fatalf("入口映射泄露/日志伪装成拨号：%s", data)
				}
			}
		}
		unallocated := "10.203.0.199"
		if kind == D.TypeAAAA {
			unallocated = "fd90:abcd::beef"
		}
		e.appendDNSRecord(DNSRecord{scope: scope, Source: "lookup", Initiator: dnsInitiatorProxy, Domain: "entry.test", Type: D.Type(kind).String(), Answers: []string{ip, unallocated}})
		row := e.filteredDNSRecords("node")[0]
		if row.EntryAddressUnavailable || !slices.Equal(row.Answers, []string{unallocated}) {
			t.Fatal(row)
		}
		e.appendDNSRecord(DNSRecord{scope: scope, Source: "exchange", Initiator: "manual", Domain: "entry.test", Type: D.Type(kind).String(), Rcode: "NXDOMAIN", Answers: []string{}})
		if row = e.filteredDNSRecords("all")[0]; row.EntryAddressUnavailable || row.Rcode != "NXDOMAIN" {
			t.Fatal(row)
		}
		// 备用验证得到的 RR 也必须经过同一个池的过滤，且 A/AAAA 不可串用。
		m := new(D.Msg)
		m.SetReply(query)
		typ := D.Type(kind).String()
		for _, v := range []string{ip, unallocated} {
			rr, err := D.NewRR(fmt.Sprintf("%s 60 IN %s %s", query.Question[0].Name, typ, v))
			if err != nil {
				t.Fatal(err)
			}
			m.Answer = append(m.Answer, rr)
		}
		ref, _ := entryReferenceAnswerWithMapper(query, m, scope.mapper)
		if ref == nil || !slices.Equal(ref.Addresses, []string{unallocated}) {
			t.Fatalf("加密核对泄露映射或跨地址族：%+v", ref)
		}
	}
}

func TestManualQueryAndHistoryUseSameNodeDisclosure(t *testing.T) {
	dns, _ := revisionDNS(t, []string{"198.18.2.66"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Node, type: socks5, server: entry.test, port: 443}]\nrules: ['MATCH,DIRECT']", dns))
	for _, host := range []string{"entry.test", "ordinary.test"} {
		reply := featureCall(t, e, "dns.query", map[string]string{"domain": host, "type": "A"})
		if !reply.OK {
			t.Fatal(reply.Error)
		}
		data, err := json.Marshal(reply.Data)
		if err != nil {
			t.Fatal(err)
		}
		row := DNSRecord{}
		if err := json.Unmarshal(data, &row); err != nil {
			t.Fatal(err)
		}
		stored := waitDNSRecord(t, e, host, "A", "exchange")
		if !slices.Equal(row.Answers, stored.Answers) || row.EntryAddressUnavailable != stored.EntryAddressUnavailable || row.AddressWarning != "" || row.Rcode != "NOERROR" {
			t.Fatal(row, stored)
		}
		if host == "entry.test" {
			if !row.EntryAddressUnavailable || strings.Contains(string(data), "198.18.2.66") {
				t.Fatal(row)
			}
		} else if row.EntryAddressUnavailable || !slices.Equal(row.Answers, []string{"198.18.2.66"}) {
			t.Fatal(row)
		}
	}
}
