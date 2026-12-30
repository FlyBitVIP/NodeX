package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// DNS 记录的地址族与上游服务器的地址族互不相干。用同一 IPv6 本地上游验证
// 常规 system、节点入口展开的 system，以及 UDP 被截断后发往同一地址的 TCP。
func TestSystemDNSIPv6TransportForIPv4Queries(t *testing.T) {
	tcp, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("缺少 IPv6 回环接口：%v", err)
	}
	defer tcp.Close()
	udp, err := net.ListenPacket("udp6", tcp.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	var udpCalls, tcpCalls atomic.Int32
	stream := &D.Server{Listener: tcp, Handler: D.HandlerFunc(func(w D.ResponseWriter, query *D.Msg) {
		tcpCalls.Add(1)
		previewDNSAnswer(w, query)
	})}
	packet := &D.Server{PacketConn: udp, Handler: D.HandlerFunc(func(w D.ResponseWriter, query *D.Msg) {
		udpCalls.Add(1)
		if query.Question[0].Name == "truncated.test." {
			answer := new(D.Msg).SetReply(query)
			answer.Truncated = true
			_ = w.WriteMsg(answer)
			return
		}
		previewDNSAnswer(w, query)
	})}
	go func() { _ = stream.ActivateAndServe() }()
	go func() { _ = packet.ActivateAndServe() }()
	defer stream.Shutdown()
	defer packet.Shutdown()

	old := resolver.DisableIPv6.Load()
	defer resolver.DisableIPv6.Store(old)
	resolver.DisableIPv6.Store(true)
	physical := physicalNameservers([]string{"udp://" + tcp.Addr().String() + "#DIRECT"})
	mdns.NodexSetSystemDNS(physical, "")
	defer mdns.NodexSetSystemDNS(nil, "尚未读取系统 DNS")
	for host, servers := range map[string][]mdns.NameServer{
		"physical.test.":  {{Net: "system"}},
		"truncated.test.": physical,
	} {
		r := mdns.NewResolver(mdns.Config{Main: servers})
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		answer, err := r.ExchangeContext(ctx, new(D.Msg).SetQuestion(host, D.TypeA))
		cancel()
		if err != nil || !slices.Contains(entryMessageAddresses(answer), netip.MustParseAddr("127.0.0.1")) {
			t.Fatalf("IPv6 物理 DNS 查询 %s 失败：%v %v", host, answer, err)
		}
	}
	if udpCalls.Load() != 2 || tcpCalls.Load() != 1 || !resolver.DisableIPv6.Load() {
		t.Fatalf("UDP=%d TCP=%d DisableIPv6=%v", udpCalls.Load(), tcpCalls.Load(), resolver.DisableIPv6.Load())
	}
}

func TestSystemDNSIPv6TransportIsScoped(t *testing.T) {
	old := resolver.DisableIPv6.Load()
	defer resolver.DisableIPv6.Store(old)
	resolver.DisableIPv6.Store(true)
	servers := physicalNameservers(normalizePhysicalDNS([]string{"fe80::53%en0"}, ""))
	if len(servers) != 1 || servers[0].ProxyAdapter == nil {
		t.Fatal("带接口名的系统 DNS 未保留专用传输")
	}
	ctx := t.Context()
	metadata := C.Metadata{Type: C.INNER, NetWork: C.UDP, DstIP: netip.MustParseAddr("fe80::53%en0"), DstPort: 53}
	transport := servers[0].ProxyAdapter.(*physicalDNSv6)
	if err := transport.ResolveUDP(ctx, &metadata); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*C.Metadata){
		func(m *C.Metadata) { m.Type = C.TUN },
		func(m *C.Metadata) { m.DstIP = m.DstIP.WithZone("en1") },
		func(m *C.Metadata) { m.DstIP = netip.MustParseAddr("2001:db8::53") },
		func(m *C.Metadata) { m.DstPort = 443 },
		func(m *C.Metadata) { m.Host = "example.invalid" },
	} {
		candidate := metadata
		change(&candidate)
		if err := transport.ResolveUDP(ctx, &candidate); err == nil {
			t.Fatalf("系统 DNS 允许了不匹配的请求：%+v", candidate)
		}
	}
	// 即使是同一 IPv6 地址、同一 53 端口，普通 DIRECT 也不能获得系统 DNS 权限。
	if err := outbound.NewDirect().ResolveUDP(ctx, &metadata); !errors.Is(err, resolver.ErrIPVersion) {
		t.Fatalf("普通 DIRECT 意外获得 IPv6 权限：%v", err)
	}
}
