package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"testing"
	"time"
)

// 通过和平台相同的 JSON 命令读取真实 Mihomo 快照，并经实际 SOCKS 入口验证出口。
func TestNestedSelectionsUseDirectMembersAcrossRealProfiles(t *testing.T) {
	for _, tt := range []struct {
		parent, child, preferred, standby, concrete, unrelated string
		childFirst                                             bool
	}{
		{"远山出站", "南边的候补池", "雨季一号", "晨光二号", "北坡专线", "未引用中转", true},
		{"ORBIT Office", " Spare Pool #7 ", "Olive-first", "Violet-reserve", " Node Room 6 ", "Unused Route 3", false},
	} {
		t.Run(tt.parent, func(t *testing.T) {
			first, second, concrete := startGlobalSocksFixture(t), startGlobalSocksFixture(t), startGlobalSocksFixture(t)
			health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(health.Close)
			echo := startEcho(t)
			format := func(members []string) string {
				names, _ := json.Marshal(members)
				return fmt.Sprintf(`proxies:
  - {name: %q, type: socks5, server: 127.0.0.1, port: %d}
  - {name: %q, type: socks5, server: 127.0.0.1, port: %d}
  - {name: %q, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: %q, type: select, default-selected: REJECT-DROP, proxies: %s}
  - {name: %q, type: fallback, url: %q, proxies: [%q, %q]}
  - {name: %q, type: select, proxies: [DIRECT]}
rules: [%q]
`, tt.preferred, first.port, tt.standby, second.port, tt.concrete, concrete.port,
					tt.parent, names, tt.child, health.URL, tt.preferred, tt.standby, tt.unrelated, "MATCH,"+tt.parent)
			}
			members := []string{tt.concrete, tt.child, "REJECT-DROP"}
			kinds := []string{"node", "group", "builtin"}
			if tt.childFirst {
				members[0], members[1] = members[1], members[0]
				kinds[0], kinds[1] = kinds[1], kinds[0]
			}
			config := format(members)
			e := featureEngine(t, config)
			invoke := func(method string, payload any) {
				t.Helper()
				if reply := featureCall(t, e, method, payload); !reply.OK {
					t.Fatalf("%s: %+v", method, reply.Error)
				}
			}
			group := func(name, want string) ProxyGroup {
				t.Helper()
				var snapshot struct {
					Data Snapshot `json:"data"`
				}
				if err := json.Unmarshal([]byte(e.Invoke("core.snapshot", "{}")), &snapshot); err != nil {
					t.Fatal(err)
				}
				index := slices.IndexFunc(snapshot.Data.Groups, func(row ProxyGroup) bool { return row.Name == name })
				if index < 0 || snapshot.Data.Groups[index].Now != want || globalGroupNow(t, name) != want {
					t.Fatalf("组 %q 未选中 %q，快照为 %+v", name, want, snapshot.Data.Groups)
				}
				return snapshot.Data.Groups[index]
			}
			checkHealth := func(node string, wantHealthy bool) {
				t.Helper()
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_, err := allProxies()[node].URLTest(ctx, health.URL, nil)
				if (err == nil) != wantHealthy {
					t.Fatalf("节点 %q 健康检查错误：%v", node, err)
				}
			}
			assertRoute := func(egress *globalSocksFixture) {
				t.Helper()
				previous := egress.count(echo.Port)
				conn := connectSocks(t, echo, e.port)
				defer conn.Close()
				assertEcho(t, conn, "direct-member-hierarchy")
				if egress.count(echo.Port) != previous+1 {
					t.Fatal("真实业务未经过策略选择的 SOCKS 出口")
				}
			}
			row := group(tt.parent, members[0])
			if !row.Selectable || !slices.Equal(row.All, members) || len(row.Members) != len(members) {
				t.Fatalf("父组成员、顺序或选择权限错误：%+v", row)
			}
			for i, rowMember := range row.Members {
				if rowMember.Name != members[i] || rowMember.Kind != kinds[i] || rowMember.Type == "" {
					t.Fatalf("第 %d 位未保留成员名称及类型：%+v", i, rowMember)
				}
			}
			checkHealth(tt.preferred, true)
			checkHealth(tt.standby, true)
			if tt.childFirst {
				assertRoute(first)
			} else {
				assertRoute(concrete)
			}
			invoke("core.select", map[string]string{"group": tt.parent, "name": tt.concrete})
			group(tt.parent, tt.concrete)
			assertRoute(concrete)
			invoke("core.select", map[string]string{"group": tt.parent, "name": tt.child})
			group(tt.parent, tt.child)
			assertRoute(first)

			invoke("core.select", map[string]string{"group": "GLOBAL", "name": tt.parent})
			invoke("core.mode", map[string]string{"mode": "global"})
			invoke("core.select", map[string]string{"group": tt.parent, "name": tt.concrete})
			group("GLOBAL", tt.parent)
			assertRoute(concrete)
			invoke("core.select", map[string]string{"group": tt.parent, "name": tt.child})
			first.fail.Store(true)
			checkHealth(tt.preferred, false)
			checkHealth(tt.standby, true)
			group(tt.child, tt.standby)
			group(tt.parent, tt.child)
			group("GLOBAL", tt.parent)
			assertRoute(second)

			handoff, err := e.ExportHandoff()
			if err != nil || !reflect.DeepEqual(handoff.Selections, map[string]string{tt.parent: tt.child, "GLOBAL": tt.parent}) {
				t.Fatalf("只应记录显式父组/全局选择：%+v %v", handoff.Selections, err)
			}
			invoke("core.stop", nil)
			e = previewEngine(t)
			t.Cleanup(func() { e.Invoke("core.stop", "{}") })
			e.port = freeFeaturePort(t)
			invoke("core.start", StartOptions{Config: config, Revision: "restarted", Mode: "global", Selections: handoff.Selections})
			group(tt.parent, tt.child)
			group("GLOBAL", tt.parent)
			checkHealth(tt.preferred, false)
			checkHealth(tt.standby, true)
			assertRoute(second)

			remaining := []string{tt.concrete, "REJECT-DROP"}
			if !tt.childFirst {
				remaining[0], remaining[1] = remaining[1], remaining[0]
			}
			invoke("core.start", StartOptions{Config: format(remaining), Revision: "renewed", Mode: "global", RefreshRevision: "restarted", ConfirmReconnect: true, Selections: handoff.Selections})
			if after := group(tt.parent, remaining[0]); !slices.Equal(after.All, remaining) {
				t.Fatalf("更新后还展示不再被父组引用的子组：%+v", after)
			}
			group("GLOBAL", tt.parent)
			if restorableSelections()[tt.parent] != "" {
				t.Fatal("失效选择后的默认成员被当作显式选择保存")
			}
		})
	}
}

// 通过平台共用的选择 RPC 切换节点，并核对 SOCKS 实际流量的出口。
func TestAutomaticGroupsAllowExplicitMemberSelection(t *testing.T) {
	for _, kind := range []string{"fallback", "url-test"} {
		t.Run(kind, func(t *testing.T) {
			first, preferred, standby := startGlobalSocksFixture(t), startGlobalSocksFixture(t), startGlobalSocksFixture(t)
			health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(health.Close)
			echo := startEcho(t)
			groupName := "测试组 " + kind
			config := fmt.Sprintf(`proxies:
  - {name: 原始出口, type: socks5, server: 127.0.0.1, port: %d}
  - {name: 备用出口, type: socks5, server: 127.0.0.1, port: %d}
  - {name: 手选出口, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: %q, type: %s, url: %q, proxies: [原始出口, 备用出口, 手选出口]}
  - {name: 父组, type: select, proxies: [%q, DIRECT]}
rules: ["MATCH,父组"]
`, first.port, standby.port, preferred.port, groupName, kind, health.URL, groupName)
			e := featureEngine(t, config)
			snapshot := func(reply Reply) Snapshot {
				t.Helper()
				if !reply.OK {
					t.Fatal(reply.Error)
				}
				data, err := json.Marshal(reply.Data)
				if err != nil {
					t.Fatal(err)
				}
				var result Snapshot
				if err := json.Unmarshal(data, &result); err != nil {
					t.Fatal(err)
				}
				return result
			}
			assertGroup := func(snap Snapshot, wantFixed, wantNow string) {
				t.Helper()
				index := slices.IndexFunc(snap.Groups, func(group ProxyGroup) bool { return group.Name == groupName })
				if index < 0 {
					t.Fatalf("自动组未出现在快照：%+v", snap.Groups)
				}
				group := snap.Groups[index]
				if !group.Selectable || group.Fixed == nil || *group.Fixed != wantFixed || (wantNow != "" && group.Now != wantNow) {
					t.Fatalf("自动组应可手选，固定项=%q，当前出口=%q，实际：%+v", wantFixed, wantNow, group)
				}
				if globalGroupNow(t, "父组") != groupName {
					t.Fatal("修改自动组成员后，父组未继续指向子组")
				}
			}
			assertRoute := func(egress *globalSocksFixture) {
				t.Helper()
				before := egress.count(echo.Port)
				conn := connectSocks(t, echo, e.port)
				defer conn.Close()
				assertEcho(t, conn, "explicit-automatic-group-choice")
				if egress.count(echo.Port) != before+1 {
					t.Fatal("实际业务未经过期望出口")
				}
			}
			assertGroup(snapshot(featureCall(t, e, "core.snapshot", nil)), "", "")
			if _, saved := restorableSelections()[groupName]; saved {
				t.Fatal("首次使用时不应固定自动选择")
			}
			assertGroup(snapshot(featureCall(t, e, "core.select", map[string]string{"group": groupName, "name": "原始出口"})), "原始出口", "原始出口")
			previous := connectSocks(t, echo, e.port)
			t.Cleanup(func() { previous.Close() })
			assertEcho(t, previous, "before-user-pins-another-member")
			selection := map[string]string{"group": groupName, "name": "手选出口"}
			assertGroup(snapshot(featureCall(t, e, "core.select", selection)), "手选出口", "手选出口")
			assertModeConnectionClosed(t, previous)
			assertRoute(preferred)
			if selected := restorableSelections()[groupName]; selected != "手选出口" {
				t.Fatalf("内核交接漏掉手动选择：%q", selected)
			}

			// 两种组类型都须能在全局模式直接手选，下次启动恢复同一子组和手动选择。
			snapshot(featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "父组"}))
			snapshot(featureCall(t, e, "core.mode", map[string]string{"mode": "global"}))
			selection["name"] = "原始出口"
			assertGroup(snapshot(featureCall(t, e, "core.select", selection)), "原始出口", "原始出口")
			if globalGroupNow(t, "GLOBAL") != "父组" {
				t.Fatal("手选自动组成员后覆盖了全局出口")
			}
			assertRoute(first)
			handoff, err := e.ExportHandoff()
			if err != nil {
				t.Fatal(err)
			}
			snapshot(featureCall(t, e, "core.stop", nil))
			e = previewEngine(t)
			t.Cleanup(func() { e.Invoke("core.stop", "{}") })
			e.port = freeFeaturePort(t)
			snap := snapshot(featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "restarted", Mode: "global", Selections: handoff.Selections}))
			assertGroup(snap, "原始出口", "原始出口")
			if globalGroupNow(t, "GLOBAL") != "父组" {
				t.Fatal("重启后全局出口丢失")
			}
			assertRoute(first)

			// 已固定的最后一项失效，故障转移应立刻选用排在它前面且仍可用的项。
			if kind == "fallback" {
				selection["name"] = "手选出口"
				assertGroup(snapshot(featureCall(t, e, "core.select", selection)), "手选出口", "手选出口")
				first.fail.Store(true)
				preferred.fail.Store(true)
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				for _, member := range []string{"原始出口", "备用出口", "手选出口"} {
					_, err := allProxies()[member].URLTest(ctx, health.URL, nil)
					if (err == nil) != (member == "备用出口") {
						t.Fatalf("健康检查未复现固定项失效：%s %v", member, err)
					}
				}
				assertRoute(standby)
				assertGroup(snapshot(featureCall(t, e, "core.snapshot", nil)), "", "备用出口")
			}
		})
	}
}

func TestProxyGroupDoesNotListImplicitFallbackAndKeepsExplicitBuiltin(t *testing.T) {
	e := featureEngine(t, "proxy-groups: [{name: Empty bucket, type: select, include-all-proxies: true}, {name: Only outlet, type: select, proxies: [COMPATIBLE]}]\nrules: ['MATCH,Empty bucket']\n")
	for _, group := range e.snapshotLocked().Groups {
		if group.Name == "Empty bucket" && (len(group.All) != 0 || len(group.Members) != 0 || group.Now != "COMPATIBLE") {
			t.Fatalf("空组的内核拨号兜底不属于其成员：%+v", group)
		}
		if group.Name == "Only outlet" && (len(group.Members) != 1 || group.Members[0].Kind != "builtin" || group.Members[0].Name != "COMPATIBLE") {
			t.Fatalf("订阅显式列出的相同出口应保留：%+v", group)
		}
	}
}

func TestNamedDirectOutboundRemainsAnIndependentlyTestableNode(t *testing.T) {
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(health.Close)
	e := featureEngine(t, "proxies: [{name: Custom Exit, type: direct}]\nproxy-groups: [{name: Outbound, type: select, proxies: [Custom Exit, DIRECT]}]\nrules: ['MATCH,Outbound']\n")
	snapshot := e.snapshotLocked()
	idx := slices.IndexFunc(snapshot.Groups, func(group ProxyGroup) bool { return group.Name == "Outbound" })
	if idx < 0 || !reflect.DeepEqual(snapshot.Groups[idx].Members, []ProxyGroupMember{
		{Name: "Custom Exit", Type: "Direct", Kind: "node"}, {Name: "DIRECT", Type: "Direct", Kind: "builtin"},
	}) {
		t.Fatalf("未区分订阅命名节点和真正的内置出口：%+v", snapshot.Groups)
	}
	if !slices.ContainsFunc(snapshot.Nodes, func(node ProxyNode) bool {
		return node.Name == "Custom Exit" && node.Type == "Direct"
	}) {
		t.Fatalf("订阅命名节点从测速目录丢失：%+v", snapshot.Nodes)
	}
	if reply := featureCall(t, e, "core.delay", map[string]any{"name": "Custom Exit", "url": health.URL, "timeout": 2000}); !reply.OK {
		t.Fatalf("命名直连的实际 HTTP 204 测速失败：%+v", reply.Error)
	}
}
