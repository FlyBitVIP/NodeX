package coreadapter

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
)

func assertModeConnectionClosed(t *testing.T, connection net.Conn) {
	t.Helper()
	_ = connection.SetReadDeadline(time.Now().Add(2 * time.Second))
	var data [1]byte
	_, err := connection.Read(data[:])
	if socketErr, ok := err.(net.Error); err == nil || (ok && socketErr.Timeout()) {
		t.Fatalf("之前的连接仍然占用旧出口：%v", err)
	}
}

func TestRouteModeRetiresTCPOnRealRuleAndGlobalChanges(t *testing.T) {
	ruleExit, globalExit := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	target := startEcho(t)
	e := featureEngine(t, fmt.Sprintf(`
proxies:
  - {name: RuleExit, type: socks5, server: 127.0.0.1, port: %d}
  - {name: GlobalExit, type: socks5, server: 127.0.0.1, port: %d}
rules: ["MATCH,RuleExit"]
`, ruleExit.port, globalExit.port))
	if reply := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "GlobalExit"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	port, generation, configuration := e.port, e.generation, e.current
	switchMode := func(mode string) {
		t.Helper()
		if reply := featureCall(t, e, "core.mode", map[string]string{"mode": mode}); !reply.OK {
			t.Fatal(reply.Error)
		}
		if e.port != port || e.generation != generation || e.current != configuration {
			t.Fatal("切换模式更换了监听端口、运行代次或配置实例")
		}
	}
	ruleConn := connectSocks(t, target, port)
	defer ruleConn.Close()
	assertEcho(t, ruleConn, "rule-first")
	// 指定了独立出口的入站不参与全局模式选择，既有连接应继续传输。
	pinned, inbound := net.Pipe()
	defer pinned.Close()
	var metadata = C.Metadata{NetWork: C.TCP, Type: C.SOCKS5, SpecialProxy: "DIRECT"}
	if err := metadata.SetRemoteAddress(target.String()); err != nil {
		t.Fatal(err)
	}
	go tunnel.Tunnel.HandleTCPConn(inbound, &metadata)
	assertEcho(t, pinned, "pinned-before-switch")
	switchMode("rule")
	assertEcho(t, ruleConn, "same-mode")
	switchMode("global")
	assertModeConnectionClosed(t, ruleConn)
	assertEcho(t, pinned, "pinned-after-switch")
	globalConn := connectSocks(t, target, port)
	defer globalConn.Close()
	assertEcho(t, globalConn, "global")
	if ruleExit.count(target.Port) != 1 || globalExit.count(target.Port) != 1 {
		t.Fatal("全局模式没有把新连接交给预选的全局出口")
	}
	switchMode("rule")
	assertModeConnectionClosed(t, globalConn)
	assertEcho(t, pinned, "pinned-after-return")
	next := connectSocks(t, target, port)
	defer next.Close()
	assertEcho(t, next, "rule-return")
	if ruleExit.count(target.Port) != 2 || globalExit.count(target.Port) != 1 {
		t.Fatal("切回规则模式后，新连接没有重新匹配规则")
	}
}

func TestRouteModeReleasesUDPAssociationOnSameSourcePort(t *testing.T) {
	dns, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer dns.Close()
	dnsStarted := make(chan struct{})
	go func() {
		var query [512]byte
		if _, _, err := dns.ReadFrom(query[:]); err == nil {
			// 测试服务端暂不应答，使规则组的 UDP 映射保持待解析状态。
			close(dnsStarted)
		}
	}()
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, nameserver: ['%s']}\nrules: ['IP-CIDR,127.0.0.0/8,REJECT', 'MATCH,REJECT']\n", dns.LocalAddr()))
	if reply := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "DIRECT"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	target, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		var buffer [64]byte
		for {
			count, address, err := target.ReadFromUDP(buffer[:])
			if err != nil {
				return
			}
			_, _ = target.WriteToUDP(buffer[:count], address)
		}
	}()
	client, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: e.port})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	port := target.LocalAddr().(*net.UDPAddr).Port
	header := []byte{0, 0, 0, 1, 127, 0, 0, 1, byte(port >> 8), byte(port)}
	assertDatagram := func(mode string, echoed bool) {
		t.Helper()
		if reply := featureCall(t, e, "core.mode", map[string]string{"mode": mode}); !reply.OK {
			t.Fatal(reply.Error)
		}
		timeout := 300 * time.Millisecond
		if echoed {
			timeout = 2 * time.Second
		}
		_ = client.SetReadDeadline(time.Now().Add(timeout))
		payload := append(header, []byte(mode)...)
		if _, err := client.Write(payload); err != nil {
			t.Fatal(err)
		}
		var buffer [64]byte
		count, err := client.Read(buffer[:])
		if echoed && (err != nil || count < len(header) || string(buffer[len(header):count]) != mode) {
			t.Fatalf("模式 %s 未转发复用源端口的 UDP 包：%x %v", mode, buffer[:count], err)
		}
		if timeoutErr, ok := err.(net.Error); !echoed && (!ok || !timeoutErr.Timeout()) {
			t.Fatalf("UDP 仍沿用旧模式发送：%x %v", buffer[:count], err)
		}
	}
	assertDatagram("global", true)
	assertDatagram("rule", false)
	assertDatagram("global", true)

	if reply := featureCall(t, e, "core.mode", map[string]string{"mode": "rule"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	const host = "pending-route.invalid"
	request := append([]byte{0, 0, 0, 3, byte(len(host))}, host...)
	request = append(request, byte(port>>8), byte(port), 'a')
	if _, err := client.Write(request); err != nil {
		t.Fatal(err)
	}
	select {
	case <-dnsStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("未触发待完成的规则 DNS 查询")
	}
	assertDatagram("global", true)
}

func TestRouteModeRestoresOnNextCoreStart(t *testing.T) {
	const source = "mode: rule\nrules: ['MATCH,DIRECT']\n"
	e := featureEngine(t, source)
	if _, err := e.invoke("core.mode", `{"mode":"global"}`); err != nil || tunnel.Mode() != tunnel.Global {
		t.Fatalf("运行中的切换应立即生效：%v", err)
	}
	if _, err := e.invoke("core.stop", `{}`); err != nil {
		t.Fatal(err)
	}
	next := NewEngine()
	if err := next.Initialize(e.dataDir); err != nil {
		t.Fatal(err)
	}
	if got := next.snapshotLocked(); got.State != "stopped" || got.Mode != "global" || got.SystemProxy || got.Tun {
		t.Fatalf("打开客户端应恢复模式，但仅恢复模式不会接管网络：state=%s mode=%s", got.State, got.Mode)
	}
	next.port = freeFeaturePort(t)
	next.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	if reply := featureCall(t, next, "core.start", StartOptions{Config: source, Revision: "reopen"}); !reply.OK {
		t.Fatalf("恢复出站模式后无法连接：%+v", reply.Error)
	}
	t.Cleanup(func() { _, _ = next.invoke("core.stop", `{}`) })
	if got := next.snapshotLocked(); got.Mode != "global" || tunnel.Mode() != tunnel.Global {
		t.Fatalf("订阅中的 mode 覆盖了恢复的选择：%s", got.Mode)
	}
	if _, err := next.invoke("core.stop", `{}`); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"direct", "rule"} {
		// 主窗口停止连接后仍可以选择模式。每次保存覆盖上一项，包括恢复成默认规则。
		if _, err := next.invoke("core.mode", fmt.Sprintf(`{"mode":%q}`, mode)); err != nil {
			t.Fatal(err)
		}
		if got, err := readRouteMode(e.dataDir); err != nil || got != mode {
			t.Fatalf("上次选择未落盘：mode=%s want=%s err=%v", got, mode, err)
		}
	}
}

func TestRouteModeWriteFailureKeepsRunningMode(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "before-save-failure")
	if err := os.Mkdir(filepath.Join(e.dataDir, routeModeFile), 0700); err != nil {
		t.Fatal(err)
	}
	reply := featureCall(t, e, "core.mode", map[string]string{"mode": "direct"})
	if reply.OK || reply.Error == nil || reply.Error.Code != "STORAGE_ERROR" {
		t.Fatalf("模式写入失败应该明确返回，得到：%+v", reply)
	}
	if got := e.snapshotLocked(); got.State != "running" || got.Mode != "rule" || tunnel.Mode() != tunnel.Rule {
		t.Fatalf("保存失败影响了活动连接或模式：state=%s mode=%s", got.State, got.Mode)
	}
	assertEcho(t, connection, "after-save-failure")
}
