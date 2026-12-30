package coreadapter

import (
	"fmt"
	"net"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"golang.org/x/net/proxy"
)

func TestLocalDomainRuleNeverFallsThroughToSubscriptionDirect(t *testing.T) {
	const domain = "www.speedtest.invalid"
	upstream := startMappedSocksFixture(t, map[string]string{domain: "127.0.0.1"})
	echo := startEcho(t)
	config := fmt.Sprintf(`
proxies:
  - {name: TcpOnly, type: socks5, server: 127.0.0.1, port: %d, udp: false}
  - {name: WithUDP, type: socks5, server: 127.0.0.1, port: %d, udp: true}
proxy-groups:
  - {name: Selected, type: select, proxies: [TcpOnly, WithUDP]}
rules: ['DOMAIN-SUFFIX,speedtest.invalid,DIRECT', 'MATCH,DIRECT']
`, upstream.port, upstream.port)
	e := featureEngine(t, config)
	options := StartOptions{Config: config, Revision: "local", RefreshRevision: "feature", LocalRuleCount: 1,
		CustomOverride: "rules: ['DOMAIN-KEYWORD,speedtest,Selected', 'DOMAIN-SUFFIX,speedtest.invalid,DIRECT', 'MATCH,DIRECT']"}
	if _, err := e.startLocked(options); err != nil {
		t.Fatal(err)
	}
	// 真实的 TCP 流量必须经过代理，目标域名只有测试 SOCKS 服务器能解析。
	dialer, err := proxy.SOCKS5("tcp", fmt.Sprintf("127.0.0.1:%d", e.port), nil, &net.Dialer{Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := dialer.Dial("tcp", fmt.Sprintf("%s:%d", domain, echo.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	assertEcho(t, conn, "selected")
	if upstream.count(echo.Port) != 1 {
		t.Fatal("TCP 没有经过手动指定的策略组")
	}
	check := func(want string) {
		t.Helper()
		result := readRoutingTrace(t, e, routingTraceOptions{Host: domain, Network: "udp", Port: 443})
		if result.Outbound != want {
			t.Fatalf("UDP 应走 %s，实际 %+v", want, result)
		}
	}
	check("REJECT")
	meta := &C.Metadata{Host: domain, NetWork: C.UDP}
	if hit, name := e.current.Rules[0].Match(meta, C.RuleMatchHelper{}); !hit || name != "REJECT" {
		t.Fatalf("不支持 UDP 时不能继续落入直连：%t, %q", hit, name)
	}
	wrapped := e.current.Rules[0].(C.RuleWrapper)
	wrapped.SetDisabled(true)
	check("DIRECT")
	wrapped.SetDisabled(false)
	group := e.current.Proxies["Selected"].Adapter().(interface{ Set(string) error })
	if err := group.Set("WithUDP"); err != nil {
		t.Fatal(err)
	}
	check("Selected")
	if err := group.Set("TcpOnly"); err != nil {
		t.Fatal(err)
	}
	check("REJECT")
	// 来源改变但最终文本完全相同，原生订阅的 UDP 回退语义不变。
	options.LocalRuleCount = 0
	options.RefreshRevision, options.Revision = options.Revision, "subscription"
	if _, err := e.startLocked(options); err != nil {
		t.Fatal(err)
	}
	check("DIRECT")
}
