package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/component/fakeip"
	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// 外部 Service 使用独立地址池，通过 UDP 返回映射。本地地址池未分配的地址仍可能是映射地址，
// 配置的 UDP 目的地址也无法证明应答未被劫持。
func TestExternalFakeIPServiceAnswersArePreservedButNotClaimedAsPhysicalEntry(t *testing.T) {
	pool, err := fakeip.New(fakeip.Options{IPNet: netip.MustParsePrefix("198.18.2.0/24"), Size: 16})
	if err != nil {
		t.Fatal(err)
	}
	service := mdns.NewService(nil, mdns.NewEnhancer(mdns.EnhancerConfig{
		EnhancedMode: C.DNSFakeIP, FakeIPPool: pool, FakeIPSkipper: &fakeip.Skipper{}, FakeIPTTL: 1,
	}))
	packet, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &D.Server{PacketConn: packet, Handler: D.HandlerFunc(func(w D.ResponseWriter, q *D.Msg) {
		answer, lookupErr := service.ServeMsg(context.Background(), q)
		if lookupErr != nil {
			answer = new(D.Msg)
			answer.SetRcode(q, D.RcodeServerFailure)
		}
		_ = w.WriteMsg(answer)
	})}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	upstream := packet.LocalAddr().String()
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", upstream, upstream))
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	generation := e.generation
	for attempt := 0; attempt < 2; attempt++ {
		ips, step := observeDialEntryDNS(context.Background(), "externally-mapped.invalid")
		if len(ips) != 1 || !dnsBenchmarkRange.Contains(ips[0]) || step.AddressWarning == "" || step.Status != "ok" {
			t.Fatalf("外部真实合成应答未被准确保留/标注：%+v ips=%v", step, ips)
		}
		if resolver.IsExistFakeIP(ips[0]) {
			t.Fatal("fixture错误：外部地址不应由本内核池分配")
		}
		peer := &net.TCPAddr{IP: net.IP(ips[0].AsSlice()), Port: 1443}
		if actualEntryAddress(peer, ips, "1443") != "" || matchingEntryAddress(peer, ips, "1443") != peer.String() {
			t.Fatal("DNS候选与观测对端相同，仍不应把保留网段升级为真实物理入口")
		}
		found := false
		for _, row := range e.dnsRecordsCopy() {
			if row.Domain == "externally-mapped.invalid" && row.Type == "A" && row.Source == "lookup" {
				if len(row.Answers) != 0 || !row.EntryAddressUnavailable || row.Error != "" || row.AddressWarning != "" || row.Upstream != "" {
					t.Fatalf("原始应答/错误/来源标注不正确：%+v", row)
				}
				found = true
			}
		}
		if row := waitDNSRecord(t, e, "externally-mapped.invalid", "A", "upstream"); !strings.Contains(row.Upstream, upstream) {
			t.Fatal(row)
		}
		if !found {
			t.Fatal("没有记录本次外部Service的UDP应答")
		}
		assertEcho(t, connection, fmt.Sprintf("mapping-observation-%d", attempt))
		if e.generation != generation {
			t.Fatal("观测改动了运行代次")
		}
	}
}

func TestBenchmarkAnnotationDoesNotFilterOrClassifyArbitraryUserFakePools(t *testing.T) {
	for _, answer := range []string{"198.18.2.66", "198.19.255.254", "::ffff:198.18.2.66"} {
		if dnsAddressWarning([]string{answer}) == "" {
			t.Fatalf("缺少测试保留地址提示：%s", answer)
		}
	}
	for _, answer := range []string{"192.168.1.2", "127.0.0.4", "198.20.0.1", "198.17.255.255", "2001:db8::4", "node.invalid"} {
		if dnsAddressWarning([]string{answer}) != "" {
			t.Fatalf("按任意地址范围误判为标准映射：%s", answer)
		}
	}
	peer := &net.TCPAddr{IP: net.ParseIP("192.168.1.2"), Port: 443}
	if actualEntryAddress(peer, []netip.Addr{netip.MustParseAddr("192.168.1.2")}, "443") != peer.String() {
		t.Fatal("合法内网入口的已有观测语义被改变")
	}
}
