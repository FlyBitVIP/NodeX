package coreadapter

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter/inbound"
	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/component/trie"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/socks5"
	"github.com/metacubex/mihomo/transport/tuic"
	"github.com/metacubex/mihomo/tunnel/statistic"
	"github.com/metacubex/quic-go"
	"github.com/metacubex/sing-quic/hysteria2"
	"github.com/metacubex/sing/common/logger"
	M "github.com/metacubex/sing/common/metadata"
	N "github.com/metacubex/sing/common/network"
	mtls "github.com/metacubex/tls"
)

// 记录对端使用的临时 UDP 源端口，在测试结束后重新绑定该端口，
// 通过系统绑定结果验证连接已释放。
type previewQUICPeerSocket struct {
	net.PacketConn
	mu                sync.Mutex
	peers             map[string]bool
	packet            chan struct{}
	beforeFirstPacket func() // 仅多入口用例在握手前同步三个本地 UDP 对端。
}

func (p *previewQUICPeerSocket) ReadFrom(buffer []byte) (int, net.Addr, error) {
	n, address, err := p.PacketConn.ReadFrom(buffer)
	if err == nil {
		p.mu.Lock()
		p.peers[address.String()] = true
		before := p.beforeFirstPacket
		p.beforeFirstPacket = nil
		p.mu.Unlock()
		if before != nil {
			before()
		}
		select {
		case p.packet <- struct{}{}:
		default:
		}
	}
	return n, address, err
}

func (p *previewQUICPeerSocket) addresses() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	result := make([]string, 0, len(p.peers))
	for address := range p.peers {
		result = append(result, address)
	}
	return result
}

func newPreviewQUICSocket(t *testing.T) *previewQUICPeerSocket {
	return newPreviewQUICSocketOn(t, "udp4", "127.0.0.1:0")
}

func newPreviewQUICSocketOn(t *testing.T, network, address string) *previewQUICPeerSocket {
	t.Helper()
	socket, err := net.ListenPacket(network, address)
	if err != nil {
		t.Fatal(err)
	}
	p := &previewQUICPeerSocket{PacketConn: socket, peers: map[string]bool{}, packet: make(chan struct{}, 256)}
	t.Cleanup(func() { p.Close() })
	return p
}

func assertPreviewQUICPortsReleased(t *testing.T, p *previewQUICPeerSocket) {
	t.Helper()
	addresses := p.addresses()
	if len(addresses) == 0 {
		t.Fatal("真实 QUIC 对端未收到任何 UDP 数据")
	}
	for _, address := range addresses {
		network := "udp4"
		if parsed, err := netip.ParseAddrPort(address); err == nil && parsed.Addr().Is6() {
			network = "udp6"
		}
		deadline := time.Now().Add(time.Second)
		for {
			probe, err := net.ListenPacket(network, address)
			if err == nil {
				probe.Close()
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("独立测速返回后 UDP 源端口仍占用：%s %v", address, err)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
}

type previewQUICFixture struct {
	kind         string
	socket       *previewQUICPeerSocket
	pin          string
	sniMu        sync.Mutex
	sni          []string
	requests     atomic.Int32
	viaSocks     atomic.Int32
	destinations atomic.Int32
	badRequests  atomic.Int32
	obfsPassword string
}

func (f *previewQUICFixture) serveTCP(connection net.Conn, destination string) error {
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(time.Second))
	if destination == "private-exit.invalid:1080" {
		addr, _, _, err := socks5.ServerHandshake(connection, nil)
		if err != nil {
			return err
		}
		f.viaSocks.Add(1)
		destination = addr.String()
	}
	if destination != "target.invalid:80" {
		f.badRequests.Add(1)
		return fmt.Errorf("意外目标")
	}
	f.destinations.Add(1)
	request, err := http.ReadRequest(bufio.NewReader(connection))
	if err != nil {
		return err
	}
	defer request.Body.Close()
	if request.Method != http.MethodHead || request.Host != "target.invalid" || request.URL.Path != "/generate_204" {
		f.badRequests.Add(1)
		return fmt.Errorf("未保持原始HTTP目标")
	}
	f.requests.Add(1)
	_, err = io.WriteString(connection, "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
	return err
}

func (f *previewQUICFixture) NewConnection(_ context.Context, connection net.Conn, metadata M.Metadata) error {
	return f.serveTCP(connection, metadata.Destination.String())
}

func (f *previewQUICFixture) NewPacketConnection(_ context.Context, connection N.PacketConn, _ M.Metadata) error {
	_ = connection.Close()
	return fmt.Errorf("本测试仅验证代理TCP请求，不提供UDP目标转发")
}

func newPreviewQUICFixture(t *testing.T, kind string) *previewQUICFixture {
	return newPreviewQUICFixtureOn(t, kind, "udp4")
}

func newPreviewQUICFixtureOn(t *testing.T, kind, network string, obfsPassword ...string) *previewQUICFixture {
	t.Helper()
	seed := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	cert := seed.TLS.Certificates[0]
	seed.Close()
	pin := sha256.Sum256(cert.Certificate[0])
	address := "127.0.0.1:0"
	if network == "udp6" {
		address = "[::1]:0"
	}
	f := &previewQUICFixture{kind: kind, socket: newPreviewQUICSocketOn(t, network, address), pin: hex.EncodeToString(pin[:])}
	if len(obfsPassword) > 0 {
		f.obfsPassword = obfsPassword[0]
	}
	config := &mtls.Config{Certificates: []mtls.Certificate{{Certificate: cert.Certificate, PrivateKey: cert.PrivateKey}}, NextProtos: []string{"h3"}, MinVersion: mtls.VersionTLS13}
	config.GetConfigForClient = func(hello *mtls.ClientHelloInfo) (*mtls.Config, error) {
		f.sniMu.Lock()
		f.sni = append(f.sni, hello.ServerName)
		f.sniMu.Unlock()
		if hello.ServerName != "example.com" {
			return nil, fmt.Errorf("fixture拒绝非预期SNI")
		}
		return nil, nil
	}
	quicConfig := &quic.Config{MaxIdleTimeout: 300 * time.Millisecond, HandshakeIdleTimeout: 300 * time.Millisecond, EnableDatagrams: true}
	if kind == "hysteria2" {
		service, err := hysteria2.NewService[string](hysteria2.ServiceOptions{Context: context.Background(), Logger: logger.NOP(), TLSConfig: config, QUICConfig: quicConfig, Handler: f, SalamanderPassword: f.obfsPassword})
		if err != nil {
			t.Fatal(err)
		}
		service.UpdateUsers([]string{"fixture"}, []string{"fixture-password"})
		if err := service.Start(f.socket); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { service.Close() })
	} else {
		var uuid [16]byte
		for i := range uuid {
			uuid[i] = 0x11
		}
		server, err := tuic.NewServer(&tuic.ServerOption{TlsConfig: config, QuicConfig: quicConfig, Users: map[[16]byte]string{uuid: "fixture-password"}, AuthenticationTimeout: 120 * time.Millisecond,
			HandleTcpFn: func(conn net.Conn, address socks5.Addr, _ ...inbound.Addition) error {
				return f.serveTCP(conn, address.String())
			},
			HandleUdpFn: func(_ socks5.Addr, packet C.UDPPacket, _ ...inbound.Addition) error { packet.Drop(); return nil },
		}, f.socket)
		if err != nil {
			t.Fatal(err)
		}
		go func() { _ = server.Serve() }()
		t.Cleanup(func() { server.Close() })
	}
	return f
}

func (f *previewQUICFixture) configuration(dns, identity string) string {
	port := f.socket.LocalAddr().(*net.UDPAddr).Port
	uuid := ""
	if f.kind == "tuic" {
		uuid = ", uuid: 11111111-1111-1111-1111-111111111111"
	}
	if f.obfsPassword != "" {
		uuid += ", obfs: salamander, obfs-password: " + f.obfsPassword
	}
	return fmt.Sprintf("ipv6: true\ndns: {ipv6: true, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: QUIC, type: %s, server: example.com, port: %d, password: %s%s, fingerprint: '%s', ip-version: ipv4-prefer}]\nrules: ['MATCH,DIRECT']\n", dns, dns, f.kind, port, identity, uuid, f.pin)
}

func TestPreviewQUICRealProtocolsPreserveTLSDefaultSNIAuthenticationAndReleaseSockets(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			fixture := newPreviewQUICFixture(t, kind)
			dns, calls := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
			e := previewEngine(t)
			baselineDNS, baselineProxyDNS := resolver.DefaultResolver, resolver.ProxyServerHostResolver
			baselineSelections := currentSelections()
			up, down := statistic.DefaultManager.Total()
			configuration := fixture.configuration(dns, "fixture-password")
			probe := func(configuration string) Reply {
				return featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 1500})
			}
			if reply := probe(configuration); !reply.OK {
				t.Fatalf("真实 %s TLS/鉴权/HTTP204失败：%+v", kind, reply.Error)
			}
			assertPreviewQUICPortsReleased(t, fixture.socket)
			fixture.sniMu.Lock()
			firstSNI := append([]string(nil), fixture.sni...)
			fixture.sniMu.Unlock()
			if len(firstSNI) == 0 || firstSNI[0] != "example.com" || fixture.requests.Load() != 1 || fixture.badRequests.Load() != 0 || calls.Load() == 0 {
				t.Fatalf("原始域名SNI/目标/privateDNS未保留：SNI=%v requests=%d errors=%d dns=%d", firstSNI, fixture.requests.Load(), fixture.badRequests.Load(), calls.Load())
			}
			beforeWrong := fixture.requests.Load()
			if reply := probe(fixture.configuration(dns, "incorrect-password")); reply.OK || reply.Error.Code != "DELAY_FAILED" {
				t.Fatalf("真实错误鉴权被成功或错误分类：%+v", reply)
			}
			if fixture.requests.Load() != beforeWrong {
				t.Fatal("错误鉴权仍获得目标HTTP响应")
			}
			assertPreviewQUICPortsReleased(t, fixture.socket)
			if reply := probe(strings.Replace(configuration, "server: example.com", "server: entry.invalid, sni: example.com", 1)); !reply.OK {
				t.Fatalf("显式SNI未保留：%+v", reply.Error)
			}
			assertPreviewQUICPortsReleased(t, fixture.socket)
			wrongTLS := strings.Replace(configuration, "fingerprint: '", "sni: wrong.invalid, fingerprint: '", 1)
			if reply := probe(wrongTLS); reply.OK || reply.Error.Code != "DELAY_FAILED" {
				t.Fatalf("服务器拒绝SNI仍被判成功：%+v", reply)
			}
			assertPreviewQUICPortsReleased(t, fixture.socket)
			if reply := probe(strings.Replace(configuration, fixture.pin, strings.Repeat("0", 64), 1)); reply.OK || reply.Error.Code != "DELAY_FAILED" {
				t.Fatalf("错误证书指纹被放松：%+v", reply)
			}
			assertPreviewQUICPortsReleased(t, fixture.socket)
			if kind == "hysteria2" {
				// HY2 内部包裹 PacketDialer 执行混淆，确认专用 socket 仍支持该路径。
				obfuscated := newPreviewQUICFixtureOn(t, kind, "udp4", "fixture-obfs")
				if reply := probe(obfuscated.configuration(dns, "fixture-password")); !reply.OK || obfuscated.requests.Load() != 1 || obfuscated.badRequests.Load() != 0 {
					t.Fatalf("真实Salamander混淆未保留：%+v", reply)
				}
				assertPreviewQUICPortsReleased(t, obfuscated.socket)
			}
			// 先预热 QUIC 的全局定时设施，再重复创建/结束会话，不能随次数保留后台任务。
			time.Sleep(400 * time.Millisecond)
			goroutines := runtime.NumGoroutine()
			for round := 0; round < 8; round++ {
				if reply := probe(configuration); !reply.OK {
					t.Fatalf("第%d次真实QUIC测速失败：%+v", round, reply.Error)
				}
				assertPreviewQUICPortsReleased(t, fixture.socket)
			}
			deadline := time.Now().Add(2 * time.Second)
			for runtime.NumGoroutine() > goroutines+10 && time.Now().Before(deadline) {
				time.Sleep(20 * time.Millisecond)
			}
			if actual := runtime.NumGoroutine(); actual > goroutines+10 {
				t.Fatalf("重复测速后协程持续增加：before=%d after=%d", goroutines, actual)
			}
			u, d := statistic.DefaultManager.Total()
			if e.state != "stopped" || e.generation != 0 || e.current != nil || e.systemProxy || tunActive() || len(e.previewCancels) != 0 || resolver.DefaultResolver != baselineDNS || resolver.ProxyServerHostResolver != baselineProxyDNS || !reflect.DeepEqual(currentSelections(), baselineSelections) || u != up || d != down {
				t.Fatal("独立QUIC测速改变活动解析器/选择/统计/生命周期或泄漏名额")
			}
		})
	}
}

func TestPreviewQUICBlackholeTimeoutAndExplicitStartCancelReleaseUDP(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			fixture := newPreviewQUICFixture(t, kind)
			blackhole := newPreviewQUICSocket(t)
			go func() {
				buffer := make([]byte, 2048)
				for {
					if _, _, err := blackhole.ReadFrom(buffer); err != nil {
						return
					}
				}
			}()
			dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
			configuration := strings.Replace(fixture.configuration(dns, "fixture-password"), fmt.Sprintf("port: %d", fixture.socket.LocalAddr().(*net.UDPAddr).Port), fmt.Sprintf("port: %d", blackhole.LocalAddr().(*net.UDPAddr).Port), 1)
			e := previewEngine(t)
			if reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 150}); reply.OK || reply.Error.Code != "DELAY_TIMEOUT" {
				t.Fatalf("真实UDP黑洞没有按预算超时：%+v", reply)
			}
			assertPreviewQUICPortsReleased(t, blackhole)
			// 取消场景用另一个真实 UDP 端口，不能把上一轮迟到报文误当本轮握手。
			cancelBlackhole := newPreviewQUICSocket(t)
			go func() {
				buffer := make([]byte, 2048)
				for {
					if _, _, err := cancelBlackhole.ReadFrom(buffer); err != nil {
						return
					}
				}
			}()
			configuration = strings.Replace(configuration, fmt.Sprintf("port: %d", blackhole.LocalAddr().(*net.UDPAddr).Port), fmt.Sprintf("port: %d", cancelBlackhole.LocalAddr().(*net.UDPAddr).Port), 1)
			payload, _ := json.Marshal(previewDelayOptions{Config: configuration, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 30000})
			result := make(chan Reply, 1)
			go func() {
				var reply Reply
				_ = json.Unmarshal([]byte(e.Invoke("core.previewDelay", string(payload))), &reply)
				result <- reply
			}()
			select {
			case <-cancelBlackhole.packet:
			case <-time.After(time.Second):
				t.Fatal("未真正开始UDP握手")
			}
			zero := 0
			started := featureCall(t, e, "core.start", StartOptions{Config: "rules: ['MATCH,DIRECT']", Port: &zero})
			if !started.OK {
				t.Fatal(started.Error)
			}
			t.Cleanup(func() { e.Invoke("core.stop", "{}") })
			select {
			case reply := <-result:
				if reply.OK || reply.Error.Code != "STALE_OPERATION" {
					t.Fatalf("开始连接后未丢弃旧QUIC结果：%+v", reply)
				}
			case <-time.After(time.Second):
				t.Fatal("生命周期取消未终止QUIC请求")
			}
			assertPreviewQUICPortsReleased(t, cancelBlackhole)
			if len(e.previewCancels) != 0 {
				t.Fatal("取消后QUIC名额泄漏")
			}
		})
	}
}

func TestPreviewQUICIPv6PrivateResolutionIgnoresStoppedGlobalDNSHostsAndIP4P(t *testing.T) {
	probe, err := net.ListenPacket("udp6", "[::1]:0")
	if err != nil {
		t.Skip("本机未启用 IPv6 回环，无法执行真实 IPv6 QUIC 服务")
	}
	probe.Close()
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			fixture := newPreviewQUICFixtureOn(t, kind, "udp6")
			dns, calls := revisionDNS(t, nil, []string{"::1"}, 0)
			e := previewEngine(t)
			originalHosts, originalIPv6, originalIP4P := resolver.DefaultHosts, resolver.DisableIPv6.Load(), resolver.GetIP4PEnable()
			hosts := trie.New[resolver.HostValue]()
			wrong, _ := resolver.NewHostValueByIPs([]netip.Addr{netip.MustParseAddr("192.0.2.254")})
			for _, key := range []string{"example.com", "::1"} {
				if err := hosts.Insert(key, wrong); err != nil {
					t.Fatalf("未建立受控残留hosts：%v", err)
				}
			}
			resolver.DefaultHosts = resolver.NewHosts(hosts)
			resolver.DisableIPv6.Store(true)
			resolver.SetIP4PEnable(true)
			defer func() {
				resolver.DefaultHosts = originalHosts
				resolver.DisableIPv6.Store(originalIPv6)
				resolver.SetIP4PEnable(originalIP4P)
			}()
			configuration := strings.Replace(fixture.configuration(dns, "fixture-password"), "ip-version: ipv4-prefer", "ip-version: ipv6", 1)
			reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 1500})
			if !reply.OK || fixture.requests.Load() != 1 || calls.Load() == 0 {
				t.Fatalf("IPv6私有入口仍受旧全局DNS/hosts/IPv6限制：%+v dns=%d requests=%d", reply.Error, calls.Load(), fixture.requests.Load())
			}
			assertPreviewQUICPortsReleased(t, fixture.socket)
			if !resolver.DisableIPv6.Load() || !resolver.GetIP4PEnable() || resolver.DefaultHosts.DomainTrie != hosts || e.state != "stopped" || e.generation != 0 {
				t.Fatal("独立QUIC测速篡改了旧全局策略/生命周期")
			}
		})
	}
}
