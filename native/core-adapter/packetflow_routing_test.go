//go:build with_gvisor

package coreadapter

import (
	"bytes"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/gvisor/pkg/tcpip"
	"github.com/metacubex/gvisor/pkg/tcpip/transport/tcp"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/log"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// gVisor 遇到回环目标会直接回写原报文。使用文档网段模拟缓存的公网地址，
// 逐一核对两种 PacketFlow 栈确实走到了 DIRECT，且没有尝试把字面量当域名解析。
func TestPacketFlowDisabledIPv6(t *testing.T) {
	for name, ios := range map[string]bool{"macOS": false, "iOS": true} {
		t.Run(name, func(t *testing.T) {
			dns := startFeatureDNS(t, "127.0.0.1")
			e := featureEngine(t, fmt.Sprintf("ipv6: false\ndns: {ipv6: false, enhanced-mode: fake-ip, nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", dns))
			w := &packetTestWriter{packets: make(chan []byte, 16)}
			device, err := e.newPacketDeviceForPlatform(w, ios)
			if err != nil {
				t.Fatal(err)
			}
			defer device.Close()
			events := log.Subscribe()
			defer log.UnSubscribe(events)
			data := []byte("ipv6-disabled")
			dst := netip.MustParseAddrPort("[2001:db8::23]:31415")
			if !device.inject(ipv6UDPPacket(netip.MustParsePrefix(tunIPv6Address).Addr(), dst.Addr(), 42123, dst.Port(), data)) {
				t.Fatal("未接收 IPv6 报文")
			}
			timeout := time.After(3 * time.Second)
		waitReject:
			for {
				select {
				case event := <-events:
					if strings.Contains(event.Payload, dst.String()) && strings.Contains(event.Payload, "IPv6 已关闭") {
						break waitReject
					}
				case <-timeout:
					t.Fatal("未收到对应目标的地址族错误")
				}
			}
			fake := allocatedRecordTestFakeIP(t, "ipv4-only.example.invalid")
			if !device.inject(ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), fake, 42124, packetFlowUDPEcho(t), data)) {
				t.Fatal("未接收 IPv4 报文")
			}
			reply := waitPacket(t, w.packets, 4)
			if len(reply) < 28 || !bytes.Equal(reply[12:16], fake.AsSlice()) || !bytes.Equal(reply[(reply[0]&15)*4+8:], data) {
				t.Fatalf("IPv4 应从 %v 回包，实际收到 %x", fake, reply)
			}
		})
	}
}

type packetFlowKeyRecorder struct {
	tunBackend
	key string
}

func (r *packetFlowKeyRecorder) HandleUDPPacket(packet C.UDPPacket, m *C.Metadata) {
	r.key = C.NewPacketAdapter(packet, m).Key()
}

func TestPacketFlowRealUDPDestinations(t *testing.T) {
	recorder := &packetFlowKeyRecorder{}
	router := tunPacketRouter{tunBackend: recorder, engine: NewEngine()}
	src := net.UDPAddrFromAddrPort(netip.MustParseAddrPort("198.18.0.1:54112"))
	key := func(address string, port uint16) string {
		m := &C.Metadata{Type: C.TUN, NetWork: C.UDP, RawSrcAddr: src, DstIP: netip.MustParseAddr(address), DstPort: port}
		router.HandleUDPPacket(&tunDestinationPacket{source: src}, m)
		if m.RawSrcAddr != src || m.DstIP.String() != address || m.DstPort != port {
			t.Fatal("会话隔离不能修改路由所用地址")
		}
		return recorder.key
	}
	for _, pair := range [][2]string{{"192.0.2.1", "192.0.2.2"}, {"2001:db8::1", "2001:db8::2"}} {
		first := key(pair[0], 443)
		if first == key(pair[1], 443) || first != key(pair[0], 443) {
			t.Fatal("UDP 443 应按目标隔离，连续访问同一目标时应复用")
		}
		if key(pair[0], 3478) != src.String() || key(pair[1], 3479) != src.String() {
			t.Fatal("普通真实 IP 的 UDP 映射不应被拆分")
		}
	}
}

func TestIOSPacketFlowTCPLimits(t *testing.T) {
	d, err := NewEngine().newPacketDeviceForPlatform(&packetTestWriter{}, true)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	ip := d.stack.(*iosPacketStack).ip
	var send tcpip.TCPSendBufferSizeRangeOption
	var receive tcpip.TCPReceiveBufferSizeRangeOption
	if e := ip.TransportProtocolOption(tcp.ProtocolNumber, &send); e != nil {
		t.Fatal(e)
	}
	if e := ip.TransportProtocolOption(tcp.ProtocolNumber, &receive); e != nil {
		t.Fatal(e)
	}
	const initial = 20 * 1024
	if send.Default != initial || send.Max <= initial || send.Max != iosPacketSendMax ||
		receive.Default != initial || receive.Max != initial {
		t.Fatalf("只能放宽 iOS 本地 TCP 发送上限，实际发送 %+v、接收 %+v", send, receive)
	}
}

// 两个域名解析到同一个实际 IP 和端口，模拟应用复用 UDP socket 请求多个 CDN 域名。
// 两个出口均在本机回显，既要核对应用看到的回包地址，也要核对内核匹配的出口。
func TestPacketFlowUDPDomainsUseOwnRules(t *testing.T) {
	// 受控 DNS 和回显不需要地理库，adb 测试进程也没有 JVM 可读取 APK 资源。
	previousGeo := openBundledGeoResource
	openBundledGeoResource = nil
	t.Cleanup(func() { openBundledGeoResource = previousGeo })
	t.Run("gVisor", func(t *testing.T) { testPacketFlowUDPDomains(t, false) })
	t.Run("iOS", func(t *testing.T) { testPacketFlowUDPDomains(t, true) })
}

// 使用两套真实 PacketFlow 数据栈。相同来源访问不同目标时既要检查普通 UDP，
// 也要验证已有的 QUIC 分流路径，并确认热切换后访问旧目的地能立即更换出口。
func TestPacketFlowUDPRouteAcrossProfiles(t *testing.T) {
	for name, ios := range map[string]bool{"macOS": false, "iOS": true} {
		t.Run(name, func(t *testing.T) {
			config, _ := udpRouteConfig(t)
			e := featureEngine(t, config+"rules: ['IP-CIDR,192.0.2.11/32,A,no-resolve', 'MATCH,B']\n")
			w := &packetTestWriter{packets: make(chan []byte, 16)}
			d, err := e.newPacketDeviceForPlatform(w, ios)
			if err != nil {
				t.Fatal(err)
			}
			if !activePacketDevice.CompareAndSwap(nil, d) {
				d.Close()
				t.Fatal("测试前已有 PacketFlow")
			}
			t.Cleanup(stopPacketFlow)
			probe := func(dst string, want byte) {
				t.Helper()
				for _, port := range []uint16{443, 8321} {
					packet := ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), netip.MustParseAddr(dst), 42012, port, []byte("ok?"))
					if !d.inject(packet) {
						t.Fatal("隧道未接收 UDP 报文")
					}
					reply := waitPacket(t, w.packets, 4)
					if len(reply) < 31 || !bytes.Equal(reply[len(reply)-3:], []byte{'o', 'k', want}) {
						t.Fatalf("%s:%d 应走 %c，收到 %x", dst, port, want, reply)
					}
				}
			}
			probe("192.0.2.11", 'A')
			probe("192.0.2.12", 'B')
			probe("192.0.2.11", 'A')
			tun := true
			reply := featureCall(t, e, "core.start", StartOptions{Config: config + "rules: ['MATCH,B']\n",
				Revision: "new", ProfileID: "new", SwitchProfile: true, HotReloadOnly: true, Tun: &tun, RefreshRevision: e.revision})
			if !reply.OK || activePacketDevice.Load() != d {
				t.Fatalf("热切换没有保留现有 PacketFlow：%+v", reply.Error)
			}
			probe("192.0.2.13", 'B')
			probe("192.0.2.11", 'B')
		})
	}
}

func testPacketFlowUDPDomains(t *testing.T, ios bool) {
	dns := startFeatureDNS(t, "127.0.0.1")
	e := featureEngine(t, fmt.Sprintf(`ipv6: false
dns: {enhanced-mode: fake-ip, nameserver: ['%s']}
proxies: [{name: OTHER, type: direct}]
rules: ['DOMAIN,video.example.invalid,DIRECT', 'MATCH,OTHER']
`, dns))
	w := &packetTestWriter{packets: make(chan []byte, 16)}
	d, err := e.newPacketDeviceForPlatform(w, ios)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	const sourcePort = 42111
	dstPort := packetFlowUDPEcho(t)
	for _, host := range []string{"other.example.invalid", "video.example.invalid", "other.example.invalid"} {
		fake := allocatedRecordTestFakeIP(t, host)
		input := ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), fake, sourcePort, dstPort, []byte(host))
		if !d.inject(input) {
			t.Fatal("隧道拒绝 UDP 报文")
		}
		reply := waitPacket(t, w.packets, 4)
		if len(reply) < 28 || !bytes.Equal(reply[12:16], fake.AsSlice()) || !bytes.Equal(reply[(reply[0]&15)*4+8:], []byte(host)) {
			t.Fatalf("%s 应从 %s 回包，实际收到 %x", host, fake, reply)
		}
	}
	routes := packetFlowUDPRoutes(sourcePort, dstPort)
	if routes["other.example.invalid"] != "OTHER" || routes["video.example.invalid"] != "DIRECT" {
		t.Fatalf("同源端口的多个域名没有分别按规则建立会话：%v", routes)
	}
}

func packetFlowUDPEcho(t *testing.T) uint16 {
	t.Helper()
	echo, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { echo.Close() })
	go func() {
		var buf [256]byte
		for {
			n, peer, err := echo.ReadFrom(buf[:])
			if err != nil {
				return
			}
			_, _ = echo.WriteTo(buf[:n], peer)
		}
	}()
	return uint16(echo.LocalAddr().(*net.UDPAddr).Port)
}

func packetFlowUDPRoutes(sourcePort, dstPort uint16) map[string]string {
	routes := make(map[string]string)
	statistic.DefaultManager.Range(func(tr statistic.Tracker) bool {
		info := tr.Info()
		m := info.Metadata
		if m.SrcPort == sourcePort && m.DstPort == dstPort && len(info.Chain) != 0 {
			routes[m.Host] = info.Chain[0]
		}
		return true
	})
	return routes
}
