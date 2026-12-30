package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	D "github.com/miekg/dns"
	"golang.org/x/net/proxy"
)

// 直接调用 DIRECT 无法覆盖真实入站在匹配和拨号前的两次 hosts 查询。
// 同一个域名重复经混合端口访问，并要求规则与拨号阶段都选中 IPv4。
func TestDualStackHostsThroughMixedPort(t *testing.T) {
	target := startEcho(t)
	e := featureEngine(t, `ipv6: false
dns: {enable: true, use-hosts: true, ipv6: true}
hosts: {dual.test: ['::1', '127.0.0.1']}
rules: ['IP-CIDR,127.0.0.1/32,DIRECT,no-resolve', 'MATCH,REJECT']
`)
	dial, err := proxy.SOCKS5("tcp", fmt.Sprintf("127.0.0.1:%d", e.port), nil, &net.Dialer{Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	for i := range 64 {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		conn, err := dial.(proxy.ContextDialer).DialContext(ctx, "tcp", net.JoinHostPort("dual.test", fmt.Sprint(target.Port)))
		cancel()
		if err != nil {
			t.Fatalf("第 %d 次请求失败：%v", i+1, err)
		}
		assertEcho(t, conn, "双栈 hosts 匹配与拨号一致")
		conn.Close()
	}
}

func TestStaticHostsRespectDNSAddressFamilies(t *testing.T) {
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1")
	for _, tc := range []struct{ ipv6, dns bool }{{false, false}, {false, true}, {true, false}, {true, true}} {
		t.Run(fmt.Sprintf("ipv6=%t/dns=%t", tc.ipv6, tc.dns), func(t *testing.T) {
			featureEngine(t, fmt.Sprintf(`ipv6: %t
dns: {enable: true, use-hosts: true, ipv6: %t}
hosts: {dual.test: ['::1', '127.0.0.1']}
rules: ['MATCH,DIRECT']
`, tc.ipv6, tc.dns))
			for _, qtype := range []uint16{D.TypeA, D.TypeAAAA} {
				answer, err := resolver.DefaultService.ServeMsg(t.Context(), new(D.Msg).SetQuestion("dual.test.", qtype))
				if err != nil || answer == nil || answer.Rcode != D.RcodeSuccess {
					t.Fatalf("hosts 查询失败：%v / %v", answer, err)
				}
				want := 1
				if qtype == D.TypeAAAA && !(tc.ipv6 && tc.dns) {
					want = 0
				}
				if len(answer.Answer) != want {
					t.Fatalf("%s 应返回 %d 条，得到 %v", D.TypeToString[qtype], want, answer.Answer)
				}
			}
		})
	}
}

// 切换订阅会继承反查缓存。旧 hosts 已移走的地址不能再命中原域名规则，
// 但未改动的 hosts 和应用仍在使用的普通 DNS 映射必须保留。
func TestStaticHostsMappingFollowsProfile(t *testing.T) {
	const profile = `ipv6: false
dns: {enable: true, use-hosts: true, enhanced-mode: redir-host}
hosts: {moving.test: 192.0.2.15, same.test: 192.0.2.17}
rules: ['MATCH,DIRECT']
`
	e := featureEngine(t, profile)
	check := func(ip, want string) {
		t.Helper()
		got, ok := resolver.FindHostByIP(netip.MustParseAddr(ip))
		if ok != (want != "") || got != want {
			t.Fatalf("反查 %s 得到 %q (%t)，期望 %q", ip, got, ok, want)
		}
	}
	for _, name := range []string{"moving.test.", "same.test."} {
		if _, err := resolver.DefaultService.ServeMsg(t.Context(), new(D.Msg).SetQuestion(name, D.TypeA)); err != nil {
			t.Fatal(err)
		}
	}
	check("192.0.2.15", "moving.test")
	check("192.0.2.17", "same.test")
	resolver.InsertHostByIP(netip.MustParseAddr("192.0.2.18"), "dynamic.test")
	result := featureCall(t, e, "core.start", StartOptions{
		Config:    strings.Replace(profile, "192.0.2.15", "192.0.2.16", 1),
		ProfileID: "new", Revision: "new", RefreshRevision: e.revision, SwitchProfile: true, HotReloadOnly: true,
	})
	if !result.OK {
		t.Fatal(result.Error)
	}
	check("192.0.2.15", "")
	check("192.0.2.17", "same.test")
	check("192.0.2.18", "dynamic.test")
}

// 最终目的地址的协议族与本机接入代理服务器的协议族相互独立。
// 用 IPv4 的 SOCKS 上游接收完整 IPv6 目标，防止把 DIRECT 的检查误放到分流前。
func TestIPv6DestinationViaIPv4Proxy(t *testing.T) {
	const address = "2001:db8::67"
	upstream := startMappedSocksFixture(t, map[string]string{address: "127.0.0.1"})
	target := startEcho(t)
	e := featureEngine(t, fmt.Sprintf(`ipv6: false
proxies: [{name: LocalRelay, type: socks5, server: 127.0.0.1, port: %d}]
rules: ['IP-CIDR6,2001:db8::/32,LocalRelay,no-resolve', 'MATCH,DIRECT']
`, upstream.port))
	dial, err := proxy.SOCKS5("tcp", fmt.Sprintf("127.0.0.1:%d", e.port), nil, &net.Dialer{Timeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, err := dial.(proxy.ContextDialer).DialContext(ctx, "tcp", net.JoinHostPort(address, fmt.Sprint(target.Port)))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	assertEcho(t, conn, "远端代理接收 IPv6 目标")
}

func TestDirectAddressFamilies(t *testing.T) {
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1")
	target := startEcho(t)
	listener, err := net.Listen("tcp6", "[::1]:0")
	if err == nil {
		defer listener.Close()
		go func() {
			if c, err := listener.Accept(); err == nil {
				defer c.Close()
				_, _ = io.Copy(c, c)
			}
		}()
	}
	for _, enabled := range []bool{false, true} {
		t.Run(fmt.Sprintf("ipv6=%t", enabled), func(t *testing.T) {
			// 域名用静态 hosts 指向同一个回显服务。两组都关闭 AAAA，不依赖外网 DNS。
			e := featureEngine(t, fmt.Sprintf("ipv6: %t\ndns: {ipv6: false}\nhosts: {echo.test: 127.0.0.1}\nrules: ['MATCH,DIRECT']\n", enabled))
			direct := e.current.Proxies["DIRECT"]
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			for _, host := range []string{"echo.test", "127.0.0.1", "::ffff:127.0.0.1", "::1"} {
				address := net.JoinHostPort(host, fmt.Sprint(target.Port))
				if host == "::1" && enabled {
					if listener == nil {
						t.Logf("系统不支持 IPv6 回环，跳过双栈 IPv6 成功用例：%v", err)
						continue
					}
					address = listener.Addr().String()
				}
				m := &C.Metadata{NetWork: C.TCP, Type: C.TUN}
				if err := m.SetRemoteAddress(address); err != nil {
					t.Fatal(err)
				}
				conn, dialErr := direct.DialContext(ctx, m)
				if !enabled && host == "::1" {
					if conn != nil {
						conn.Close()
						t.Fatal("关闭 IPv6 后仍建立了 IPv6 直连")
					}
					m.NetWork = C.UDP
					pc, udpErr := direct.ListenPacketContext(ctx, m)
					if pc != nil {
						pc.Close()
					}
					for _, problem := range []error{dialErr, udpErr} {
						if !errors.Is(problem, resolver.ErrIPVersion) || !strings.Contains(problem.Error(), "IPv6 已关闭") || strings.Contains(problem.Error(), "dns resolve failed") {
							t.Fatalf("地址族错误被误报或未拦截：%v", problem)
						}
					}
					continue
				}
				if dialErr != nil {
					t.Fatalf("%s 直连失败：%v", address, dialErr)
				}
				assertEcho(t, conn, host)
				conn.Close()
			}
		})
	}
}

// 新连接若带着双栈时保存的目的 IP，仍应按原域名选择 A 记录。
// 静态 hosts 明确只有 IPv6 的情况不能绕到外部 DNS，也不能打开 IPv6 套接字。
func TestDirectCachedIPv6WithHost(t *testing.T) {
	e := featureEngine(t, "ipv6: false\nhosts: {both.test: ['::1', '127.0.0.1'], only6.test: '::1'}\nrules: ['MATCH,DIRECT']\n")
	direct := e.current.Proxies["DIRECT"]
	target := startEcho(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	m := &C.Metadata{NetWork: C.TCP, Type: C.TUN, Host: "both.test", DstIP: netip.IPv6Loopback(), DstPort: uint16(target.Port)}
	conn, err := direct.DialContext(ctx, m)
	if err != nil {
		t.Fatal(err)
	}
	assertEcho(t, conn, "双栈 hosts 使用 A 记录")
	conn.Close()
	m.NetWork = C.UDP
	pc, err := direct.ListenPacketContext(ctx, m)
	if err != nil {
		t.Fatal(err)
	}
	pc.Close()
	if m.DstIP != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("UDP 仍在使用过期的目标地址 %v", m.DstIP)
	}
	m.Host, m.DstIP = "only6.test", netip.Addr{}
	if pc, err := direct.ListenPacketContext(ctx, m); !errors.Is(err, resolver.ErrIPVersion) {
		if pc != nil {
			pc.Close()
		}
		t.Fatalf("纯 IPv6 hosts 应报告地址族错误：%v", err)
	}
}
