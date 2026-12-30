package coreadapter

import (
	"encoding/json"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

func TestWidgetSnapshotReadsActualSelectionAndRecentRates(t *testing.T) {
	e := featureEngine(t, `
proxies:
  - {name: 海边节点, type: socks5, server: 127.0.0.1, port: 16661}
  - {name: Forest-02, type: socks5, server: 127.0.0.1, port: 16662}
proxy-groups:
  - {name: Main route, type: select, proxies: [下层策略]}
  - {name: 下层策略, type: select, proxies: [海边节点, Forest-02]}
  - {name: Side route, type: select, proxies: [Forest-02]}
  - {name: Several exits, type: load-balance, url: 'http://127.0.0.1:1', proxies: [海边节点, Forest-02]}
rules:
  - DOMAIN,example.test,DIRECT
  - MATCH,Main route
  - MATCH,Side route
`)
	read := func(payload string) widgetSnapshot {
		t.Helper()
		var reply struct {
			OK    bool
			Data  widgetSnapshot
			Error *APIError
		}
		if err := json.Unmarshal([]byte(e.Invoke("core.widgetSnapshot", payload)), &reply); err != nil || !reply.OK {
			t.Fatalf("小组件状态读取失败：%+v %v", reply.Error, err)
		}
		return reply.Data
	}
	call := func(method string, data map[string]string) {
		t.Helper()
		if reply := featureCall(t, e, method, data); !reply.OK {
			t.Fatalf("%s: %+v", method, reply.Error)
		}
	}
	if status := read("{}"); !status.Running || status.Mode != "rule" || status.Node != "海边节点" || status.SelectedNode != "海边节点" {
		t.Fatalf("未读取规则默认组的实际节点：%+v", status)
	}
	if status := read(`{"group":"Side route"}`); status.Node != "Forest-02" || status.SelectedNode != "Forest-02" {
		t.Fatalf("未读取指定策略组的实际节点：%+v", status)
	}
	if status := read(`{"group":"Several exits"}`); status.Node != "" || status.SelectedNode != "" {
		t.Fatalf("负载均衡组展示了并不唯一的节点：%+v", status)
	}
	e.current.Rules[1].(C.RuleWrapper).SetDisabled(true)
	if status := read(`{"group":"missing"}`); status.Node != "Forest-02" {
		t.Fatalf("未跳过关闭的兜底规则：%+v", status)
	}

	call("core.select", map[string]string{"group": "GLOBAL", "name": "Main route"})
	call("core.mode", map[string]string{"mode": "global"})
	if status := read(`{"group":"Side route"}`); status.Mode != "global" || status.Node != "海边节点" || status.SelectedNode != "Forest-02" {
		t.Fatalf("全局模式未沿当前全局选择：%+v", status)
	}
	call("core.select", map[string]string{"group": "下层策略", "name": "Forest-02"})
	if status := read("{}"); status.Node != "Forest-02" {
		t.Fatalf("切换后未同步实际选择：%+v", status)
	}
	statistic.DefaultManager.PushUploaded(101)
	statistic.DefaultManager.PushDownloaded(409)
	deadline := time.Now().Add(3 * time.Second)
	for {
		status := read("{}")
		if status.Up >= 101 && status.Down >= 409 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("未读取 Mihomo 实际速率采样：%+v", status)
		}
		time.Sleep(10 * time.Millisecond)
	}

	call("core.mode", map[string]string{"mode": "direct"})
	if status := read("{}"); status.Mode != "direct" || status.Node != "DIRECT" || status.SelectedNode != "Forest-02" {
		t.Fatalf("直连模式展示了旧的代理出口：%+v", status)
	}
	call("core.select", map[string]string{"group": "下层策略", "name": "海边节点"})
	call("core.select", map[string]string{"group": "GLOBAL", "name": "DIRECT"})
	for _, mode := range []string{"direct", "global", "rule"} {
		call("core.mode", map[string]string{"mode": mode})
		if status := read(`{"group":"Main route"}`); status.SelectedNode != "海边节点" || status.Mode != mode {
			t.Fatalf("模式变更覆盖了订阅中的节点选择：%+v", status)
		}
		if status := read(`{"group":"GLOBAL"}`); status.SelectedNode != "" {
			t.Fatalf("将内置直连出口当作节点：%+v", status)
		}
	}
	call("core.stop", nil)
	if status := read("{}"); status.Running || status.Node != "" || status.SelectedNode != "" || status.Up != 0 || status.Down != 0 {
		t.Fatalf("停核仍展示旧运行数据：%+v", status)
	}
}
