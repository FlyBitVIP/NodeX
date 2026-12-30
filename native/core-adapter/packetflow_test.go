//go:build with_gvisor

package coreadapter

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

type packetTestWriter struct {
	packets  chan []byte
	failNext atomic.Bool
	failed   chan struct{}
}

func TestPacketFlowSurvivesHotProfileSwitch(t *testing.T) {
	t.Run("macOS", func(t *testing.T) { testPacketFlowHotProfileSwitch(t, false) })
	t.Run("iOS", func(t *testing.T) { testPacketFlowHotProfileSwitch(t, true) })
}

func testPacketFlowHotProfileSwitch(t *testing.T, ios bool) {
	first, _ := revisionDNS(t, []string{"192.0.2.44"}, nil, 0)
	second, _ := revisionDNS(t, []string{"192.0.2.55"}, nil, 0)
	configuration := func(dns string) string {
		return fmt.Sprintf("dns: {nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", dns)
	}
	e := featureEngine(t, configuration(first))
	writer := &packetTestWriter{packets: make(chan []byte, 16)}
	device, err := e.newPacketDeviceForPlatform(writer, ios)
	if err != nil {
		t.Fatal(err)
	}
	if !activePacketDevice.CompareAndSwap(nil, device) {
		device.Close()
		t.Fatal("测试前已有 PacketFlow")
	}
	t.Cleanup(func() { stopPacketFlow() })
	checkDNS := func(port uint16, want []byte) {
		t.Helper()
		request := new(D.Msg).SetQuestion("hot-reload.example.", D.TypeA)
		query, err := request.Pack()
		if err != nil {
			t.Fatal(err)
		}
		if !device.inject(ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), netip.MustParseAddr("198.18.0.2"), port, 53, query)) {
			t.Fatal("PacketFlow 拒绝 DNS 包")
		}
		reply := waitPacket(t, writer.packets, 4)
		body := reply[int(reply[0]&15)*4+8:]
		if !bytes.Contains(body, want) {
			t.Fatalf("DNS 没有响应预期的上游地址：%x", body)
		}
	}
	checkDNS(42034, []byte{192, 0, 2, 44})
	tun := true
	result := featureCall(t, e, "core.start", StartOptions{Config: configuration(second), Revision: "packet-flow-second", RefreshRevision: e.revision,
		SwitchProfile: true, HotReloadOnly: true, Tun: &tun})
	if !result.OK || activePacketDevice.Load() != device || device.closed.Load() {
		t.Fatalf("热切换未保留原 PacketFlow：%+v", result.Error)
	}
	checkDNS(42035, []byte{192, 0, 2, 55})
	// 新订阅的私网 Fake-IP 需要改变系统路由，旧 PacketFlow 必须继续使用已确认的配置。
	changedRoutes := "dns: {enhanced-mode: fake-ip, fake-ip-range: '10.203.0.1/24'}\nrules: ['MATCH,DIRECT']\n"
	result = featureCall(t, e, "core.start", StartOptions{Config: changedRoutes, Revision: "new-fake-pool",
		RefreshRevision: e.revision, SwitchProfile: true, HotReloadOnly: true, Tun: &tun})
	if result.Error == nil || result.Error.Code != "HOT_RELOAD_UNAVAILABLE" || activePacketDevice.Load() != device {
		t.Fatalf("新旧路由混用或中断了旧 PacketFlow：%+v", result)
	}
	checkDNS(42036, []byte{192, 0, 2, 55})
	result = featureCall(t, e, "core.start", StartOptions{Config: "ipv6: false\n" + configuration(first),
		Revision: "no-ipv6", RefreshRevision: e.revision, SwitchProfile: true, HotReloadOnly: true, Tun: &tun})
	if result.Error == nil || result.Error.Code != "HOT_RELOAD_UNAVAILABLE" || activePacketDevice.Load() != device {
		t.Fatalf("切换地址族必须交由系统重连，先保留原隧道：%+v", result)
	}
	checkDNS(42037, []byte{192, 0, 2, 55})
}

func (w *packetTestWriter) WritePacket(packet []byte, version int32) error {
	if w.failNext.CompareAndSwap(true, false) {
		close(w.failed)
		return fmt.Errorf("临时系统写入失败")
	}
	if int32(packet[0]>>4) != version {
		return fmt.Errorf("IP 版本不一致")
	}
	select {
	case w.packets <- append([]byte(nil), packet...):
		return nil
	default:
		return fmt.Errorf("测试输出队列满")
	}
}

// 从隧道注入仅带 Fake IP 的 UDP 报文，覆盖域名还原、需要 IP 的前序规则、
// 直连建会话和原地址回写。不经过桌面的 SOCKS 域名入口。
func TestPacketFlowRuleDirectDNS(t *testing.T) {
	var queries atomic.Int32
	server := previewDNSFixture(t, "udp", func(w D.ResponseWriter, q *D.Msg) {
		queries.Add(1)
		answer := new(D.Msg).SetReply(q)
		answer.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: q.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET}, A: net.IPv4(127, 0, 0, 1)}}
		_ = w.WriteMsg(answer)
	})
	featureEngine(t, fmt.Sprintf("ipv6: false\ndns: {enhanced-mode: fake-ip, nameserver: ['%s']}\nrules: ['IP-CIDR,192.0.2.0/24,REJECT', 'DOMAIN,udp.example.invalid,DIRECT', 'MATCH,REJECT']\n", server))
	writer := &packetTestWriter{packets: make(chan []byte, 8)}
	device, err := newPacketDevice(writer)
	if err != nil {
		t.Fatal(err)
	}
	defer device.Close()
	echo, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		var buf [64]byte
		if n, peer, err := echo.ReadFrom(buf[:]); err == nil {
			_, _ = echo.WriteTo(buf[:n], peer)
		}
	}()
	fake := allocatedRecordTestFakeIP(t, "udp.example.invalid")
	payload := []byte("tunnel-rule-direct")
	if !device.inject(ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), fake, 42913, uint16(echo.LocalAddr().(*net.UDPAddr).Port), payload)) {
		t.Fatal("隧道拒绝 UDP 报文")
	}
	response := waitPacket(t, writer.packets, 4)
	if len(response) < 28 || !bytes.Equal(response[12:16], fake.AsSlice()) || !bytes.Equal(response[(response[0]&15)*4+8:], payload) || queries.Load() != 1 {
		t.Fatalf("UDP 直连应只解析一次并保留原地址，实际查询 %d 次，收到 %x", queries.Load(), response)
	}
}

func TestPacketFlowUsesRealGvisorAndMihomoUDPAndDNS(t *testing.T) {
	t.Run("macOS", func(t *testing.T) { testPacketFlowUDPAndDNS(t, false) })
	t.Run("iOS", func(t *testing.T) { testPacketFlowUDPAndDNS(t, true) })
}

func testPacketFlowUDPAndDNS(t *testing.T, ios bool) {
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	go func() {
		b := make([]byte, 2048)
		for {
			n, addr, err := udp.ReadFromUDP(b)
			if err != nil {
				return
			}
			udp.WriteToUDP(b[:n], addr)
		}
	}()
	dnsServer, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer dnsServer.Close()
	go func() {
		b := make([]byte, 2048)
		for {
			n, addr, err := dnsServer.ReadFromUDP(b)
			if err != nil {
				return
			}
			response := append([]byte(nil), b[:n]...)
			if len(response) < 12 {
				continue
			}
			response[2] = 0x81
			response[3] = 0x80
			response[7] = 1
			response = append(response, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 8)
			dnsServer.WriteToUDP(response, addr)
		}
	}()
	e := NewEngine()
	e.port = port
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	// 直接注入回环地址时，sing-tun 会把原包退回设备，无法据此确认实际拨号。
	// 注入真实分配的双栈 Fake-IP，出口再由 hosts 指向受控的回环服务。
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1")
	configuration := fmt.Sprintf(`mode: direct
ipv6: true
hosts: {echo4.example.invalid: 127.0.0.1, echo6.example.invalid: '::1'}
dns:
  nameserver: [127.0.0.1:%d]
  ipv6: true
  use-hosts: false
  enhanced-mode: fake-ip
  fake-ip-range6: 'fd90:abcd::1/64'
  fake-ip-filter: ['firebox.test']
rules: [MATCH,DIRECT]
`, dnsServer.LocalAddr().(*net.UDPAddr).Port)
	configuration = bytesToValidRule(configuration)
	buf, _ := json.Marshal(StartOptions{Config: configuration, Mode: "direct"})
	var reply Reply
	if err := json.Unmarshal([]byte(e.Invoke("core.start", string(buf))), &reply); err != nil || !reply.OK {
		t.Fatalf("内核启动失败：%v %+v", err, reply.Error)
	}
	defer e.Invoke("core.stop", "{}")
	writer := &packetTestWriter{packets: make(chan []byte, 32)}
	device, err := e.newPacketDeviceForPlatform(writer, ios)
	if err != nil {
		t.Fatal(err)
	}
	defer device.Close()
	for _, invalid := range [][]byte{nil, {0x45}, {0x75, 0, 0, 0}, {0x60, 0, 0, 0}} {
		if device.inject(invalid) {
			t.Fatal("接受了无效IP包")
		}
	}
	payload := []byte("nodex-packetflow-udp")
	fake4 := allocatedRecordTestFakeIP(t, "echo4.example.invalid")
	ipPacket := ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), fake4, 42000, uint16(udp.LocalAddr().(*net.UDPAddr).Port), payload)
	if !device.inject(ipPacket) {
		t.Fatal("有效IPv4包被拒绝")
	}
	response := waitPacket(t, writer.packets, 4)
	if !bytes.Equal(response[12:16], fake4.AsSlice()) || !bytes.Equal(response[(response[0]&15)*4+8:], payload) {
		t.Fatalf("原始IP→gVisor→Mihomo→UDP出口没有往返：%x", response)
	}
	writer.failed = make(chan struct{})
	writer.failNext.Store(true)
	if !device.inject(ipPacket) {
		t.Fatal("临时写错误前输入失败")
	}
	select {
	case <-writer.failed:
	case <-time.After(5 * time.Second):
		t.Fatal("未经过真实系统写入错误分支")
	}
	if !device.inject(ipPacket) {
		t.Fatal("一次输出失败停掉了PacketFlow")
	}
	response = waitPacket(t, writer.packets, 4)
	if !bytes.Equal(response[(response[0]&15)*4+8:], payload) {
		t.Fatal("临时输出失败后没有恢复后续数据包")
	}
	query := []byte{0x35, 0x79, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 'f', 'i', 'r', 'e', 'b', 'o', 'x', 4, 't', 'e', 's', 't', 0, 0, 1, 0, 1}
	if !device.inject(ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), netip.MustParseAddr("198.18.0.2"), 42001, 53, query)) {
		t.Fatal("DNS包被拒绝")
	}
	dnsResponse := waitPacket(t, writer.packets, 4)
	ipLen := int(dnsResponse[0]&15) * 4
	if len(dnsResponse) < ipLen+8+12 || !bytes.Equal(dnsResponse[ipLen+8:ipLen+10], query[:2]) || !bytes.Contains(dnsResponse[ipLen+8:], []byte{127, 0, 0, 8}) {
		t.Fatalf("DNS劫持没有使用实际配置resolver：%x", dnsResponse)
	}
	udp6, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err == nil {
		defer udp6.Close()
		go func() {
			b := make([]byte, 2048)
			n, addr, err := udp6.ReadFromUDP(b)
			if err == nil {
				udp6.WriteToUDP(b[:n], addr)
			}
		}()
		data6 := []byte("nodex-ipv6-udp")
		query6 := new(D.Msg).SetQuestion("echo6.example.invalid.", D.TypeAAAA)
		answer, err := resolver.DefaultService.ServeMsg(context.Background(), query6)
		if err != nil || len(answer.Answer) == 0 {
			t.Fatalf("没有分配 IPv6 Fake-IP：%v %v", answer, err)
		}
		fake6 := netip.MustParseAddr(answer.Answer[0].(*D.AAAA).AAAA.String())
		if !resolver.IsExistFakeIP(fake6) {
			t.Fatalf("没有保存 IPv6 地址映射：%s", fake6)
		}
		packet6 := ipv6UDPPacket(netip.MustParsePrefix(tunIPv6Address).Addr(), fake6, 42002, uint16(udp6.LocalAddr().(*net.UDPAddr).Port), data6)
		if !device.inject(packet6) {
			t.Fatal("有效IPv6包被拒绝")
		}
		response6 := waitPacket(t, writer.packets, 6)
		if len(response6) < 48 || !bytes.Equal(response6[8:24], fake6.AsSlice()) || !bytes.Equal(response6[48:], data6) {
			t.Fatalf("IPv6实际UDP往返失败：%x", response6)
		}
	} else {
		t.Log("宿主无IPv6回环地址，IPv6出口用例未执行：", err)
	}
	if err := device.Close(); err != nil {
		t.Fatal(err)
	}
	if device.inject(ipPacket) {
		t.Fatal("关闭后的PacketFlow仍接受包")
	}
}

func bytesToValidRule(configuration string) string {
	return string(bytes.ReplaceAll([]byte(configuration), []byte("rules: [MATCH,DIRECT]"), []byte("rules: ['MATCH,DIRECT']")))
}

// iOS 的系统流量经过 PacketFlow。注入完整 TCP 握手和业务数据，校验规则模式与全局模式
// 都使用前置节点连接住宅出口；普通 mixed-port 上的成功拨号不能覆盖这条路径。
func TestPacketFlowTCPSubscriptionChain(t *testing.T) {
	t.Run("macOS", func(t *testing.T) { testPacketFlowTCPSubscriptionChain(t, false) })
	t.Run("iOS", func(t *testing.T) { testPacketFlowTCPSubscriptionChain(t, true) })
}

func testPacketFlowTCPSubscriptionChain(t *testing.T, ios bool) {
	entry := startGlobalSocksFixture(t)
	exit := startMappedSocksFixture(t, map[string]string{"203.0.113.9": "127.0.0.1"})
	echo := startEcho(t)
	e := featureEngine(t, fmt.Sprintf("proxies:\n  - {name: 前置, type: socks5, server: 127.0.0.1, port: %d}\n  - {name: 住宅, type: socks5, server: 127.0.0.1, port: %d, udp: false, dialer-proxy: 前置}\nproxy-groups: [{name: 策略, type: select, proxies: [住宅]}]\nrules: ['MATCH,策略']\n", entry.port, exit.port))
	writer := &packetTestWriter{packets: make(chan []byte, 64)}
	device, err := e.newPacketDeviceForPlatform(writer, ios)
	if err != nil {
		t.Fatal(err)
	}
	defer device.Close()
	for i, mode := range []string{"rule", "global"} {
		if mode == "global" {
			if r := featureCall(t, e, "core.mode", map[string]string{"mode": mode}); !r.OK {
				t.Fatal(r.Error)
			}
			if r := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "住宅"}); !r.OK {
				t.Fatal(r.Error)
			}
		}
		sourcePort := uint16(43000 + i)
		send := func(seq, ack uint32, flags byte, data []byte) {
			t.Helper()
			if !device.inject(packetFlowTestTCP(sourcePort, uint16(echo.Port), seq, ack, flags, data)) {
				t.Fatal("PacketFlow 拒绝 TCP 测试数据")
			}
		}
		next := func() []byte {
			t.Helper()
			for {
				p := waitPacket(t, writer.packets, 4)
				offset := int(p[0]&15) * 4
				if p[9] == 6 && len(p) >= offset+20 && binary.BigEndian.Uint16(p[offset+2:]) == sourcePort {
					return p[offset:]
				}
			}
		}
		send(100, 0, 2, nil)
		synAck := next()
		if synAck[13]&0x12 != 0x12 || binary.BigEndian.Uint32(synAck[8:]) != 101 {
			t.Fatalf("%s 未收到应答握手", mode)
		}
		ack := binary.BigEndian.Uint32(synAck[4:]) + 1
		send(101, ack, 0x10, nil)
		payload := []byte("nodex-residential-" + mode)
		send(101, ack, 0x18, payload)
		for {
			p := next()
			body := p[int(p[12]>>4)*4:]
			if len(body) == 0 && p[13]&5 == 0 {
				continue
			}
			if !bytes.Equal(body, payload) {
				t.Fatalf("%s 没有通过住宅链路取回测试报文", mode)
			}
			break
		}
		send(101+uint32(len(payload)), ack+uint32(len(payload)), 0x14, nil)
		if entry.count(exit.port) != i+1 || exit.count(echo.Port) != i+1 || entry.count(echo.Port) != 0 {
			t.Fatalf("%s 的系统流量没有依次经过前置和住宅出口", mode)
		}
	}
}

func packetFlowTestTCP(src, dst uint16, seq, ack uint32, flags byte, data []byte) []byte {
	p := make([]byte, 40+len(data))
	p[0], p[8], p[9] = 0x45, 64, 6
	binary.BigEndian.PutUint16(p[2:], uint16(len(p)))
	copy(p[12:20], []byte{198, 18, 0, 1, 203, 0, 113, 9})
	binary.BigEndian.PutUint16(p[10:], internetChecksum(p[:20]))
	tcp := p[20:]
	binary.BigEndian.PutUint16(tcp, src)
	binary.BigEndian.PutUint16(tcp[2:], dst)
	binary.BigEndian.PutUint32(tcp[4:], seq)
	binary.BigEndian.PutUint32(tcp[8:], ack)
	tcp[12], tcp[13] = 5<<4, flags
	binary.BigEndian.PutUint16(tcp[14:], 65535)
	copy(tcp[20:], data)
	pseudo := append([]byte(nil), p[12:20]...)
	pseudo = append(pseudo, 0, 6, byte(len(tcp)>>8), byte(len(tcp)))
	binary.BigEndian.PutUint16(tcp[16:], internetChecksum(append(pseudo, tcp...)))
	return p
}

func waitPacket(t *testing.T, packets <-chan []byte, version byte) []byte {
	t.Helper()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for {
		select {
		case packet := <-packets:
			if len(packet) > 0 && packet[0]>>4 == version {
				return packet
			}
		case <-timeout.C:
			t.Fatal("原始IP包没有得到回应")
			return nil
		}
	}
}

func ipv4UDPPacket(source, destination netip.Addr, sourcePort, destinationPort uint16, payload []byte) []byte {
	packet := make([]byte, 28+len(payload))
	packet[0] = 0x45
	binary.BigEndian.PutUint16(packet[2:], uint16(len(packet)))
	packet[8] = 64
	packet[9] = 17
	copy(packet[12:16], source.AsSlice())
	copy(packet[16:20], destination.AsSlice())
	binary.BigEndian.PutUint16(packet[10:], internetChecksum(packet[:20]))
	binary.BigEndian.PutUint16(packet[20:], sourcePort)
	binary.BigEndian.PutUint16(packet[22:], destinationPort)
	binary.BigEndian.PutUint16(packet[24:], uint16(len(payload)+8))
	copy(packet[28:], payload)
	return packet
}
func ipv6UDPPacket(source, destination netip.Addr, sourcePort, destinationPort uint16, payload []byte) []byte {
	packet := make([]byte, 48+len(payload))
	packet[0] = 0x60
	binary.BigEndian.PutUint16(packet[4:], uint16(len(payload)+8))
	packet[6] = 17
	packet[7] = 64
	copy(packet[8:24], source.AsSlice())
	copy(packet[24:40], destination.AsSlice())
	binary.BigEndian.PutUint16(packet[40:], sourcePort)
	binary.BigEndian.PutUint16(packet[42:], destinationPort)
	binary.BigEndian.PutUint16(packet[44:], uint16(len(payload)+8))
	copy(packet[48:], payload)
	pseudo := append([]byte(nil), packet[8:40]...)
	pseudo = append(pseudo, 0, 0, byte((len(payload)+8)>>8), byte(len(payload)+8), 0, 0, 0, 17)
	pseudo = append(pseudo, packet[40:]...)
	binary.BigEndian.PutUint16(packet[46:], internetChecksum(pseudo))
	return packet
}
func internetChecksum(data []byte) uint16 {
	var sum uint32
	for len(data) >= 2 {
		sum += uint32(binary.BigEndian.Uint16(data))
		data = data[2:]
	}
	if len(data) == 1 {
		sum += uint32(data[0]) << 8
	}
	for sum>>16 != 0 {
		sum = (sum & 65535) + (sum >> 16)
	}
	return ^uint16(sum)
}
