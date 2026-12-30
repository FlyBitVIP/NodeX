package coreadapter

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 每次都新建一条 SOCKS 连接，防止只验证 UI 和内核快照却遗漏实际走了直连的情况。
func TestRouteModeGlobalSwitchAndOfflineStart(t *testing.T) {
	a, b, c := startGlobalSocksFixture(t), startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	dst := startEcho(t)
	one := fmt.Sprintf("proxies: [{name: Exit, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Alpha, type: select, proxies: [Exit]}]\nrules: ['MATCH,Alpha']\n", a.port)
	two := fmt.Sprintf("proxies: [{name: North, type: socks5, server: 127.0.0.1, port: %d},{name: South, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Zulu, type: select, proxies: [North,South]},{name: Beta, type: select, proxies: [South]}]\nrules: ['MATCH,Zulu']\n", b.port, c.port)
	e := featureEngine(t, one)
	check := func(group string, counts [3]int) {
		t.Helper()
		conn := connectSocks(t, dst, e.port)
		assertEcho(t, conn, "switch")
		conn.Close()
		if got := [3]int{a.count(dst.Port), b.count(dst.Port), c.count(dst.Port)}; got != counts || globalGroupNow(t, "GLOBAL") != group {
			t.Fatalf("GLOBAL=%s 实际出口计数 %v，期望 %s %v", globalGroupNow(t, "GLOBAL"), got, group, counts)
		}
	}
	call := func(method string, request any) {
		t.Helper()
		if reply := featureCall(t, e, method, request); !reply.OK {
			t.Fatalf("%s: %v", method, reply.Error)
		}
	}
	firstRevision := e.revision
	call("core.mode", map[string]string{"mode": "global", "expectedRevision": firstRevision})
	check("Alpha", [3]int{1, 0, 0})
	call("core.start", StartOptions{Config: two, ProfileID: "two", Revision: "next", RefreshRevision: firstRevision, SwitchProfile: true, ConfirmReconnect: true})
	check("Zulu", [3]int{1, 1, 0})
	call("core.select", map[string]string{"group": "Zulu", "name": "South"})
	check("Zulu", [3]int{1, 1, 1})
	for key, wrong := range map[string]string{"expectedRevision": firstRevision, "expectedInstanceId": "old", "expectedProfileId": "one"} {
		reply := featureCall(t, e, "core.mode", map[string]string{"mode": "direct", key: wrong})
		if reply.OK || reply.Error == nil || reply.Error.Code != "PROFILE_CHANGED" || e.mode != "global" {
			t.Fatalf("旧模式请求未拒绝 %s: %+v", key, reply)
		}
	}
	call("core.mode", map[string]string{"mode": "global", "group": "Beta"})
	check("Beta", [3]int{1, 1, 2})
	call("core.start", StartOptions{Config: two, ProfileID: "same", Revision: "other", RefreshRevision: "next", SwitchProfile: true, ConfirmReconnect: true})
	check("Zulu", [3]int{1, 2, 2})
	call("core.stop", map[string]string{})
	call("core.mode", map[string]string{"mode": "global"})
	call("core.start", StartOptions{Config: two, ProfileID: "two", Revision: "next", Selections: map[string]string{"Zulu": "South"}})
	check("Zulu", [3]int{1, 2, 3})
	call("core.start", StartOptions{Config: two, ProfileID: "explicit", Revision: "explicit", RefreshRevision: "next", SwitchProfile: true, ConfirmReconnect: true, Selections: map[string]string{"GLOBAL": "DIRECT"}})
	check("DIRECT", [3]int{1, 2, 3})
}

func TestRouteModeAtomicGroupWriteFailure(t *testing.T) {
	e := featureEngine(t, "proxy-groups: [{name: Original, type: select, proxies: [REJECT]}, {name: Next, type: select, proxies: [DIRECT]}]\nrules: ['MATCH,DIRECT']\n")
	if reply := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "Original"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if err := os.Mkdir(filepath.Join(e.dataDir, routeModeFile), 0700); err != nil {
		t.Fatal(err)
	}
	reply := featureCall(t, e, "core.mode", map[string]string{"mode": "global", "group": "Next"})
	if reply.OK || reply.Error == nil || reply.Error.Code != "STORAGE_ERROR" || globalGroupNow(t, "GLOBAL") != "Original" || e.mode != "rule" {
		t.Fatalf("模式失败污染旧出口：%+v", reply)
	}
}

func TestNodeSwitchFailedFallbackRestoresExplicitChoice(t *testing.T) {
	a, b, c := startGlobalSocksFixture(t), startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	dst := startEcho(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer health.Close()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d},{name: B, type: socks5, server: 127.0.0.1, port: %d},{name: C, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pool, type: fallback, url: %q, proxies: [A,B,C]}]\nrules: ['MATCH,Pool']\n", a.port, b.port, c.port, health.URL))
	c.fail.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	for _, name := range []string{"A", "B", "C"} {
		if _, err := allProxies()[name].URLTest(ctx, health.URL, nil); (err != nil) != (name == "C") {
			t.Fatalf("测试节点健康状态不符合预期 %s: %v", name, err)
		}
	}
	selectMember := func(name string) bool {
		return featureCall(t, e, "core.select", map[string]any{"group": "Pool", "name": name, "selectionOnly": true}).OK
	}
	if selectMember("C") || restorableSelections()["Pool"] != "" {
		t.Fatal("未手选时不能固定自动出口")
	}
	if !selectMember("B") || selectMember("C") || globalGroupNow(t, "Pool") != "B" || restorableSelections()["Pool"] != "B" {
		t.Fatal("切换到故障节点后未恢复健康的原选择")
	}
	conn := connectSocks(t, dst, e.port)
	defer conn.Close()
	assertEcho(t, conn, "check")
	if b.count(dst.Port) != 1 || a.count(dst.Port) != 0 {
		t.Fatal("流量未走原节点 B")
	}
}
