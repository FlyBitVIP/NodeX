package coreadapter

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/socks5"
)

// SOCKS 握手使用 LocalAddr 构造应答。让系统分别分配 TCP 和 UDP 端口，
// 避免并行测试进程占用同号 UDP 端口。
type udpRelayControl struct {
	net.Conn
	relay net.Addr
}

func (c udpRelayControl) LocalAddr() net.Addr { return c.relay }

// 两个本地 SOCKS 服务只回显并标记出口，不向报文里的目标地址实际发包。
// 同时记录来源端口，防止把每个目标拆成独立连接而破坏同出口的 UDP 映射。
func startUDPRouteRelay(t *testing.T, mark byte) (int, <-chan int) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	u, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { u.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(15 * time.Second))
				if _, command, _, err := socks5.ServerHandshake(udpRelayControl{c, u.LocalAddr()}, nil); err == nil && command == socks5.CmdUDPAssociate {
					_, _ = io.Copy(io.Discard, c)
				}
			}(conn)
		}
	}()
	ports := make(chan int, 32)
	go func() {
		var p [512]byte
		for {
			n, addr, err := u.ReadFrom(p[:])
			if err != nil {
				return
			}
			if n > 10 {
				ports <- addr.(*net.UDPAddr).Port
				p[n-1] = mark
				_, _ = u.WriteTo(p[:n], addr)
			}
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, ports
}

func udpRouteConfig(t *testing.T) (string, <-chan int) {
	t.Helper()
	a, _ := startUDPRouteRelay(t, 'A')
	b, ports := startUDPRouteRelay(t, 'B')
	return fmt.Sprintf(`ipv6: false
proxies:
  - {name: A, type: socks5, server: 127.0.0.1, port: %d, udp: true}
  - {name: B, type: socks5, server: 127.0.0.1, port: %d, udp: true}
`, a, b), ports
}

func newUDPRouteProbe(t *testing.T, e *Engine) func(uint16, byte) {
	t.Helper()
	client, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: e.port})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	return func(port uint16, want byte) {
		t.Helper()
		_ = client.SetDeadline(time.Now().Add(2 * time.Second))
		payload := []byte{0, 0, 0, 1, 192, 0, 2, 11, byte(port >> 8), byte(port), '?'}
		if _, err := client.Write(payload); err != nil {
			t.Fatal(err)
		}
		var reply [64]byte
		if n, err := client.Read(reply[:]); err != nil || n != len(payload) || reply[n-1] != want {
			t.Fatalf("端口 %d 预期出口 %c，收到 %x，错误 %v", port, want, reply[:n], err)
		}
	}
}

func TestUDPReusePerOutboundAndRuleChange(t *testing.T) {
	config, ports := udpRouteConfig(t)
	e := featureEngine(t, config+"rules: ['DST-PORT,8001,A', 'MATCH,B']\n")
	probe := newUDPRouteProbe(t, e)
	probe(8001, 'A')
	probe(8002, 'B')
	probe(8003, 'B')
	if first, second := <-ports, <-ports; first != second {
		t.Fatalf("同一出口未复用源端口：%d 和 %d", first, second)
	}
	probe(8001, 'A')
	for _, disabled := range []bool{true, false} {
		result := featureCall(t, e, "core.rules.set", map[string]any{"revision": e.revision, "index": 0, "disabled": disabled})
		if !result.OK {
			t.Fatal(result.Error)
		}
		if disabled {
			probe(8001, 'B')
		} else {
			probe(8001, 'A')
		}
	}
}

// 固定来源与目标，既不能等缓存自然淘汰才改走新出口，也不能在出口没变时
// 破坏同一源端口的 NAT 映射。443 走独立的异步嗅探路径，单独覆盖。
func TestUDPRefreshRuleProvider(t *testing.T) {
	for _, scheduled := range []bool{false, true} {
		t.Run(fmt.Sprintf("scheduled=%t", scheduled), func(t *testing.T) {
			var changed atomic.Bool
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if changed.Load() {
					fmt.Fprintln(w, "192.0.2.54/32")
				} else {
					fmt.Fprintln(w, "192.0.2.11/32")
				}
			}))
			t.Cleanup(remote.Close)
			interval := 0
			if scheduled {
				interval = 1
			}
			config, ports := udpRouteConfig(t)
			e := featureEngine(t, config+fmt.Sprintf(`
rule-providers:
  sample: {type: http, url: '%s', behavior: ipcidr, format: text, interval: %d}
rules: ['IP-CIDR,127.0.0.0/8,DIRECT,no-resolve', 'DST-PORT,8000,B', 'RULE-SET,sample,A,no-resolve', 'MATCH,B']
`, remote.URL, interval))
			probe := newUDPRouteProbe(t, e)
			probe(8000, 'B')
			first := <-ports
			probe(8888, 'A')
			probe(443, 'A')
			changed.Store(true)
			if scheduled {
				deadline := time.Now().Add(8 * time.Second)
				for e.current.RuleProviders["sample"].Match(&C.Metadata{DstIP: netip.MustParseAddr("192.0.2.11")}, C.RuleMatchHelper{}) {
					if time.Now().After(deadline) {
						t.Fatal("未收到定时更新的规则")
					}
					time.Sleep(20 * time.Millisecond)
				}
			} else if r := featureCall(t, e, "resources.update", map[string]string{"id": "rule:sample"}); !r.OK {
				t.Fatal(r.Error)
			}
			probe(8888, 'B')
			probe(8000, 'B')
			if <-ports != first || <-ports != first {
				t.Fatal("重判路由时丢失同一出口的源端口")
			}
			probe(443, 'B')
			probe(8888+128, 'B')
			probe(8888, 'B')
		})
	}
}

// 旧出口只接受 TCP 握手，不应答 UDP ASSOCIATE。重新连接后，即使模式、节点名、
// 本地监听端口和用户 UDP 五元组都没变，也不能把新包继续排进旧拨号的队列。
func TestPendingUDPDoesNotOutliveProfile(t *testing.T) {
	for _, hot := range []bool{false, true} {
		t.Run(fmt.Sprintf("hot=%t", hot), func(t *testing.T) {
			blocked, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer blocked.Close()
			configuration := func(port int) string {
				return fmt.Sprintf("proxies: [{name: Same, type: socks5, server: 127.0.0.1, port: %d, udp: true}]\nrules: ['MATCH,Same']\n", port)
			}
			e := featureEngine(t, configuration(blocked.Addr().(*net.TCPAddr).Port))
			port := e.port
			client, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			_ = blocked.SetDeadline(time.Now().Add(3 * time.Second))
			msg := []byte{0, 0, 0, 1, 192, 0, 2, 11, 0x20, 0x81, '?'}
			if _, err := client.Write(msg); err != nil {
				t.Fatal(err)
			}
			old, err := blocked.AcceptTCP()
			if err != nil {
				t.Fatal(err)
			}
			defer old.Close()
			next, _ := startUDPRouteRelay(t, 'B')
			options := StartOptions{Config: configuration(next), Revision: "next", ProfileID: "new", Port: &port}
			if hot {
				options.SwitchProfile, options.HotReloadOnly, options.RefreshRevision = true, true, e.revision
			} else if _, err := e.invoke("core.stop", "{}"); err != nil {
				t.Fatal(err)
			}
			if result := featureCall(t, e, "core.start", options); !result.OK || e.port != port {
				t.Fatalf("未在原端口启动：%v", result.Error)
			}
			_ = client.SetDeadline(time.Now().Add(2 * time.Second))
			if _, err := client.Write(msg); err != nil {
				t.Fatal(err)
			}
			var reply [64]byte
			if n, err := client.Read(reply[:]); err != nil || n != len(msg) || reply[n-1] != 'B' {
				t.Fatalf("旧拨号阻塞新出口：%x %v", reply[:n], err)
			}
		})
	}
}

// 普通代理模式无需重建网卡。旧 IPv6 套接字不能继续接受同一来源发给其他端口的新包。
func TestHotProfileSwitchRemovesOldIPv6UDP(t *testing.T) {
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1")
	echo, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err != nil {
		t.Skipf("当前系统没有 IPv6 回环：%v", err)
	}
	defer echo.Close()
	e := featureEngine(t, "ipv6: true\nrules: ['MATCH,DIRECT']\n")
	client, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: e.port})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	probe := func(server *net.UDPConn, want bool) {
		t.Helper()
		port := server.LocalAddr().(*net.UDPAddr).Port
		payload := append([]byte{0, 0, 0, 4}, net.IPv6loopback...)
		payload = append(payload, byte(port>>8), byte(port), 'x')
		if _, err := client.Write(payload); err != nil {
			t.Fatal(err)
		}
		timeout := 350 * time.Millisecond
		if want {
			timeout = 2 * time.Second
		}
		_ = server.SetReadDeadline(time.Now().Add(timeout))
		var buf [16]byte
		n, _, err := server.ReadFromUDP(buf[:])
		if want && (err != nil || n != 1 || buf[0] != 'x') {
			t.Fatalf("双栈订阅未转发 IPv6：%v", err)
		}
		if timeout, ok := err.(net.Error); !want && (!ok || !timeout.Timeout()) {
			t.Fatalf("关闭 IPv6 后仍沿用了旧 UDP 套接字：%v %v", buf[:n], err)
		}
	}
	probe(echo, true)
	result := featureCall(t, e, "core.start", StartOptions{Config: "ipv6: false\nrules: ['MATCH,DIRECT']\n",
		Revision: "ipv4-only", RefreshRevision: e.revision, SwitchProfile: true, HotReloadOnly: true})
	if !result.OK {
		t.Fatal(result.Error)
	}
	other, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	probe(other, false)
	probe(echo, false)
}
