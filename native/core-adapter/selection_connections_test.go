package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// 同一个旧节点同时被两个组使用，另有一条直连。只有经过被切换组的
// 连接需要重新建立，包括外层父组委托给它的浏览器 HTTPS 长连接。
func TestNodeSwitchOnlyRetiresAffectedGroup(t *testing.T) {
	a, b := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	otherTarget, directTarget := startEcho(t), startEcho(t)
	web := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") }))
	t.Cleanup(web.Close)
	webPort := web.Listener.Addr().(*net.TCPAddr).Port
	e := featureEngine(t, fmt.Sprintf(`proxies:
  - {name: 旧出口, type: socks5, server: 127.0.0.1, port: %d}
  - {name: 新出口, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: 子组, type: select, proxies: [旧出口, 新出口]}
  - {name: 上层, type: select, proxies: [子组]}
  - {name: 独立组, type: select, proxies: [旧出口, 新出口]}
rules: ['DST-PORT,%d,独立组', 'DST-PORT,%d,DIRECT', 'MATCH,上层']
`, a.port, b.port, otherTarget.Port, directTarget.Port))
	other := connectSocks(t, otherTarget, e.port)
	direct := connectSocks(t, directTarget, e.port)
	t.Cleanup(func() { other.Close(); direct.Close() })
	assertEcho(t, other, "same-node-other-group")
	assertEcho(t, direct, "direct-before")
	transport := web.Client().Transport.(*http.Transport).Clone()
	transport.Proxy = http.ProxyURL(&url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", e.port)})
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	request := func(wantA, wantB int) {
		t.Helper()
		response, err := client.Get(web.URL)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || string(body) != "ok" || a.count(webPort) != wantA || b.count(webPort) != wantB {
			t.Fatalf("浏览器实际建连次数 A=%d B=%d，预期 %d/%d，响应 %q，错误 %v", a.count(webPort), b.count(webPort), wantA, wantB, body, err)
		}
	}
	selectMember := func(member string, success bool) {
		t.Helper()
		reply := featureCall(t, e, "core.select", map[string]any{"group": "子组", "name": member, "selectionOnly": true})
		if reply.OK != success {
			t.Fatalf("选择 %q：%+v", member, reply.Error)
		}
	}
	request(1, 0)
	selectMember("旧出口", true)
	selectMember("已移除的成员", false)
	request(1, 0)
	selectMember("新出口", true)
	request(1, 1)
	request(1, 1)
	assertEcho(t, other, "same-node-other-group-still-connected")
	assertEcho(t, direct, "direct-still-connected")
	if a.count(otherTarget.Port) != 1 || b.count(otherTarget.Port) != 0 || globalGroupNow(t, "上层") != "子组" {
		t.Fatal("切换子组误改了独立组或父组")
	}
}

// 旧 HTTP 出口在切换完成后才回复 CONNECT，该请求不在切换时已建立的连接中。
// 向业务层交付连接前需再次核对实际成员。
func TestNodeSwitchRejectsLateOldDial(t *testing.T) {
	target := startEcho(t)
	started, release := make(chan struct{}), make(chan struct{})
	markStarted := sync.OnceFunc(func() { close(started) })
	unblock := sync.OnceFunc(func() { close(release) })
	old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != target.String() {
			http.Error(w, "unexpected target", http.StatusBadRequest)
			return
		}
		markStarted()
		<-release
		conn, buffered, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		_ = buffered.Flush()
		_, _ = io.Copy(io.Discard, conn)
	}))
	t.Cleanup(old.Close)
	defer unblock()
	e := featureEngine(t, fmt.Sprintf(`proxies: [{name: 旧入口, type: http, server: 127.0.0.1, port: %d}]
proxy-groups: [{name: 测试组, type: select, proxies: [旧入口, DIRECT]}]
rules: ['MATCH,测试组']
`, old.Listener.Addr().(*net.TCPAddr).Port))
	group := allProxies()["测试组"]
	meta := &C.Metadata{NetWork: C.TCP, Type: C.SOCKS5}
	if err := meta.SetRemoteAddress(target.String()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() {
		conn, err := group.DialContext(ctx, meta)
		if conn != nil {
			_ = conn.Close()
		}
		result <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("旧出口未收到测试拨号")
	}
	if reply := featureCall(t, e, "core.select", map[string]string{"group": "测试组", "name": "DIRECT"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	unblock()
	select {
	case err := <-result:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("延迟返回的旧出口仍交给业务：%v", err)
		}
	case <-ctx.Done():
		t.Fatal("旧出口握手未完成")
	}
	next := connectSocks(t, target, e.port)
	defer next.Close()
	assertEcho(t, next, "new-route")
}

// 使用同一个 SOCKS UDP 客户端源端口连续发包，核对活动映射的实际链路及
// UUID，避免测试每次新开端口而掩盖旧 UDP 映射仍在转发的问题。
func TestNodeSwitchRebuildsUDPOnSameSourcePort(t *testing.T) {
	target, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { target.Close() })
	go func() {
		var data [32]byte
		for {
			n, peer, err := target.ReadFromUDP(data[:])
			if err != nil {
				return
			}
			_, _ = target.WriteToUDP(data[:n], peer)
		}
	}()
	e := featureEngine(t, `proxies: [{name: East, type: direct}, {name: West, type: direct}]
proxy-groups:
  - {name: Pick, type: select, proxies: [East, West]}
  - {name: Other, type: select, proxies: [East, West]}
rules: ['MATCH,Pick']
`)
	client, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: e.port})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	port := target.LocalAddr().(*net.UDPAddr).Port
	header := []byte{0, 0, 0, 1, 127, 0, 0, 1, byte(port >> 8), byte(port)}
	exchange := func(member string, sequence byte) string {
		t.Helper()
		if reply := featureCall(t, e, "core.select", map[string]any{"group": "Pick", "name": member, "selectionOnly": true}); !reply.OK {
			t.Fatal(reply.Error)
		}
		_ = client.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := client.Write(append(header, sequence)); err != nil {
			t.Fatal(err)
		}
		var response [32]byte
		n, err := client.Read(response[:])
		if err != nil || n != len(header)+1 || response[n-1] != sequence {
			t.Fatalf("切换至 %s 后首个 UDP 数据报未收到回显：%v", member, err)
		}
		var ids []string
		statistic.DefaultManager.Range(func(tracker statistic.Tracker) bool {
			info := tracker.Info()
			if info.Metadata.DstPort == uint16(port) && slices.Equal(info.Chain, []string{member, "Pick"}) {
				ids = append(ids, tracker.ID())
			}
			return true
		})
		if len(ids) != 1 {
			t.Fatalf("实际 UDP 出口与所选成员 %q 不符：%v", member, ids)
		}
		return ids[0]
	}
	first := exchange("East", 1)
	if exchange("East", 2) != first {
		t.Fatal("重复选择同一节点错误地重建了 UDP 映射")
	}
	if reply := featureCall(t, e, "core.select", map[string]string{"group": "Other", "name": "West"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if exchange("East", 3) != first {
		t.Fatal("切换共用出口的另一个策略组误关了本组 UDP 映射")
	}
	second := exchange("West", 4)
	if second == first || statistic.DefaultManager.Get(first) != nil {
		t.Fatal("切换后仍有数据报复用旧节点映射")
	}
	if exchange("East", 5) == second || statistic.DefaultManager.Get(second) != nil {
		t.Fatal("切换后仍有数据报复用旧节点映射")
	}
}
