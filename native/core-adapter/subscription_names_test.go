package coreadapter

import (
	"fmt"
	"net"
	"strings"
	"testing"
)

func TestStoppedCoreRejectsLateSubscriptionRefresh(t *testing.T) {
	e := NewEngine()
	if _, err := e.startLocked(StartOptions{Config: "rules: [MATCH,DIRECT]", Revision: "new", RefreshRevision: "old", ConfirmReconnect: true}); err == nil {
		t.Fatal("用户已关闭内核，不应由在途的订阅更新重新启动")
	}
	if e.generation != 0 || e.state != "stopped" || e.current != nil {
		t.Fatal("拒绝过期刷新后应保持停止状态")
	}
}

// 模拟 FBoard 动态流量节点名称变化及嵌套自动、故障转移和负载均衡组对它的引用。
func TestSubscriptionUsageLabelsUpdateWithoutClosingNodeOrListener(t *testing.T) {
	echo := startEcho(t)
	upstream, hits := startSocksUpstream(t)
	probe, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	e := NewEngine()
	e.port = probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	body := fmt.Sprintf(`proxies:
  - {name: 已用流量123GB, type: socks5, server: 127.0.0.1, port: %d}
  - {name: Working, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: Proxy, type: select, proxies: [Working, Auto, Fallback, Balance, 已用流量123GB]}
  - {name: Auto, type: url-test, proxies: [Working, 已用流量123GB], interval: 0}
  - {name: Fallback, type: fallback, proxies: [Working, 已用流量123GB], interval: 0}
  - {name: Balance, type: load-balance, strategy: round-robin, proxies: [Working, 已用流量123GB], interval: 0}
rules: ["MATCH,Proxy"]
`, upstream.Port, upstream.Port)
	if _, err := e.startLocked(StartOptions{Config: body, Revision: "old"}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}") })
	before := allProxies()["Working"]
	opened := connectSocks(t, echo, e.port)
	defer opened.Close()
	assertEcho(t, opened, "before")
	next := strings.ReplaceAll(body, "已用流量123GB", "已用流量125GB")
	if _, err := e.startLocked(StartOptions{Config: next, Revision: "new", RefreshRevision: "old", ConfirmReconnect: true}); err != nil {
		t.Fatal(err)
	}
	if e.generation != 1 || e.revision != "new" || before != allProxies()["Working"] || allProxies()["已用流量125GB"] == nil || allProxies()["已用流量123GB"] != nil {
		t.Fatal("节点名称应实时更新，真实节点对象和内核继续复用")
	}
	assertEcho(t, opened, "after")
	if _, ok := restorableSelections()["Auto"]; ok {
		t.Fatal("自动组被错误固定到当前节点")
	}
	if _, ok := restorableSelections()["Fallback"]; ok {
		t.Fatal("故障转移组被错误固定到当前节点")
	}
	e.Invoke("core.select", `{"group":"Proxy","name":"已用流量125GB"}`)
	if currentSelections()["Proxy"] != "已用流量125GB" {
		t.Fatal("发布后的选择器不能选中新的名称")
	}
	beforeHits := hits.Load()
	newConnection := connectSocks(t, echo, e.port)
	defer newConnection.Close()
	assertEcho(t, newConnection, "after-new-name")
	if hits.Load() == beforeHits {
		t.Fatal("新增连接没有走真实节点")
	}
}
