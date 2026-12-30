package coreadapter

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// 同一个实际内核分别验证、启动、热更和交接带覆写的订阅；全局设置与原始订阅均保留。
func TestCustomProfileRuntimeAndRouting(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0", "nameserver": []any{"9.9.9.9"}}
	echo := startEcho(t)
	port := freeFeaturePort(t)
	source := "tcp-concurrent: true\ndns: {nameserver: [1.1.1.1]}\nrules: ['MATCH,REJECT']\n"
	patch := fmt.Sprintf("mixed-port: %d\ntcp-concurrent: false\nrules: ['MATCH,REJECT']\n---\ndns:\n  nameserver: [127.0.0.1]\n  use-hosts: true\nrules: ['MATCH,DIRECT']\n", port)
	options := StartOptions{Config: source, Revision: "a", CustomOverride: patch, IncludeConfig: true}
	if !e.snapshotLocked().Capabilities["startValidatesProfile"] {
		t.Fatal("冷启动能力未向客户端公开")
	}
	bad := options
	bad.CustomOverride = "mixed-port: 0\nrules: ['MATCH,missing-group']"
	if result := featureCall(t, e, "core.start", bad); result.OK || result.Error.Code != "INVALID_CONFIG" || e.current != nil || e.generation != 0 {
		t.Fatalf("无独立预检的冷启动应拒绝最终配置中的无效规则：%+v", result)
	}
	body, _ := json.Marshal(options)
	var reply struct {
		OK   bool
		Data ValidationResult
	}
	if err := json.Unmarshal([]byte(e.Invoke("core.validate", string(body))), &reply); err != nil || !reply.OK || !reply.Data.ProfileOverrideSupported {
		t.Fatalf("validate: %+v, %v", reply, err)
	}
	var final map[string]any
	if err := yaml.Unmarshal([]byte(reply.Data.Config), &final); err != nil {
		t.Fatal(err)
	}
	dns := final["dns"].(map[string]any)
	if final["tcp-concurrent"] != false || final["mixed-port"] != port || dns["nameserver"].([]any)[0] != "127.0.0.1" || dns["listen"] != "127.0.0.1:0" {
		t.Fatalf("错误的合成结果: %s", reply.Data.Config)
	}
	if _, err := e.startLocked(options); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}") })
	handed, err := e.ExportHandoff()
	if err != nil || handed.Start.Config != source || handed.Start.CustomOverride != patch {
		t.Fatalf("交接遗漏订阅覆写: %v", err)
	}
	conn := connectSocks(t, echo, port)
	defer conn.Close()
	assertEcho(t, conn, "profile")
	next := options
	next.Config = strings.Replace(source, "1.1.1.1", "8.8.8.8", 1)
	next.Revision = "b"
	next.RefreshRevision = "a"
	gen := e.generation
	if _, err := e.startLocked(next); err != nil || e.generation != gen || e.settings.Ports.Mixed == port {
		t.Fatalf("订阅刷新干扰当前服务或设置: %v", err)
	}
	assertEcho(t, conn, "refreshed")
	next.CustomOverride = "external-controller: 0.0.0.0:9000"
	next.RefreshRevision = "b"
	if _, err := e.startLocked(next); err == nil {
		t.Fatal("不可解除平台控制器隔离")
	}
	assertEcho(t, conn, "unchanged")

	// 清除文档时恢复系统 DNS 与订阅自己的规则；仅预览不会改动运行中的套接字。
	next.CustomOverride = ""
	next.RenderOnly = true
	body, _ = json.Marshal(next)
	if err := json.Unmarshal([]byte(e.Invoke("core.validate", string(body))), &reply); err != nil || !reply.OK || reply.Data.Valid || reply.Data.Level != "rendered" {
		t.Fatalf("预览清空覆写失败: %+v，%v", reply, err)
	}
	var restored map[string]any
	if err := yaml.Unmarshal([]byte(reply.Data.Config), &restored); err != nil {
		t.Fatal(err)
	}
	nameservers := restored["dns"].(map[string]any)["nameserver"].([]any)
	if nameservers[0] != "9.9.9.9" || restored["rules"].([]any)[0] != "MATCH,REJECT" || restored["mixed-port"] == port {
		t.Fatalf("清空覆写后没有恢复订阅及系统值：%s", reply.Data.Config)
	}
	assertEcho(t, conn, "rendered")
}

func TestCustomProfileProviderAndOverlayValidation(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	base := "rules: ['MATCH,DIRECT']\n"
	for _, patch := range []string{"[]", "a: 1\na: 2", "a: 1\n---\n[]", "dns: false", "dns: {listen: x}", "providers: [\n", "mixed-port: -1", "tun: {enable: true}", "proxy-providers: {abc: {type: file, path: elsewhere}}"} {
		opts, err := settingsWithProfile(e.settings, patch)
		if err == nil {
			_, _, err = e.normalizeSettings(base, "rule", false, 0, opts)
		}
		if err == nil {
			t.Errorf("接受了不正确的覆写 %q", patch)
		}
	}
	patch := "proxy-providers: {added: {type: http, url: 'https://example.invalid/a', path: '../../outside'}}"
	prefs, err := settingsWithProfile(e.settings, patch)
	if err != nil {
		t.Fatal(err)
	}
	data, _, err := e.normalizeSettings(base, "rule", false, 0, prefs)
	if err != nil || strings.Contains(string(data), "outside") || !strings.Contains(string(data), "providers/") {
		t.Fatalf("路径未按正常订阅隔离 %s %v", data, err)
	}
}

func TestProfileOverlayPreservesLayerOrderAndTombstones(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0", "nameserver": []any{"9.9.9.9"}}
	source := "hosts: {old.example: 192.0.2.1}\nrules: ['MATCH,DIRECT']\ndns: {nameserver: [1.1.1.1]}\n"
	remote := "rule-providers: {shared: {type: http, behavior: domain, url: 'https://remote.example/rules'}, drop: {type: http, behavior: domain, url: 'https://remove.example/rules'}}"
	local := "rules: ['RULE-SET,shared,DIRECT', 'MATCH,DIRECT']"
	global := "hosts: null\nrule-providers: {shared: {url: 'https://global.example/rules'}, drop: null}\ndns: {nameserver: [8.8.8.8]}\nlog-level: info"
	subscription := "hosts: {new.example: 192.0.2.2}\nrule-providers: {shared: {url: 'https://sub.example/rules'}}\ndns: {use-hosts: true}\nlog-level: error\nrules: ['MATCH,REJECT']"
	patch := strings.Join([]string{remote, local, global, subscription}, "\n---\n")
	settings, err := settingsWithProfile(e.settings, patch)
	if err != nil {
		t.Fatal(err)
	}
	if settings.profileText() != patch || settings.LogLevel != "error" || e.settings.LogLevel == "error" {
		t.Fatal("配置交接须保留层序，运行设置须采用最后一层且不能改写基础设置")
	}
	data, _, err := e.normalizeSettings(source, "rule", false, 0, settings)
	if err != nil {
		t.Fatal(err)
	}
	var final map[string]any
	if err := yaml.Unmarshal(data, &final); err != nil {
		t.Fatal(err)
	}
	if hosts := final["hosts"].(map[string]any); len(hosts) != 1 || hosts["new.example"] != "192.0.2.2" {
		t.Fatalf("较低层的父项删除被较高层添加子项复活：%v", hosts)
	}
	providers := final["rule-providers"].(map[string]any)
	shared := providers["shared"].(map[string]any)
	if len(providers) != 1 || shared["url"] != "https://sub.example/rules" || shared["type"] != "http" || shared["behavior"] != "domain" {
		t.Fatalf("规则集没有按层合并并保留删除项：%v", providers)
	}
	dns := final["dns"].(map[string]any)
	if dns["nameserver"].([]any)[0] != "8.8.8.8" || dns["use-hosts"] != true || dns["listen"] != "127.0.0.1:0" {
		t.Fatalf("原始配置、设置和后置覆写的 DNS 顺序不正确：%v", dns)
	}
	if rules := final["rules"].([]any); len(rules) != 1 || rules[0] != "MATCH,REJECT" {
		t.Fatalf("较高层规则列表应该替换较低层：%v", rules)
	}
}

func TestProfileOverlayRejectsProtectedFieldsInAnyLayer(t *testing.T) {
	e := NewEngine()
	for _, patch := range []string{
		"a: true\n---\nsecret: hidden-candidate-value\n---\na: false",
		"tun: {enable: true}\n---\ntun: {stack: system}",
		"a: true\n---\na: true\n---\na: true\n---\na: true\n---\na: false",
	} {
		_, err := settingsWithProfile(e.settings, patch)
		if err == nil || strings.Contains(err.Error(), "hidden-candidate-value") {
			t.Fatalf("叠加覆写应逐层拒绝平台保留项和过多文档：%v", err)
		}
	}
}

func TestCustomProfileIndependentDelayUsesOverriddenProxy(t *testing.T) {
	e := previewEngine(t)
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer target.Close()
	// 原始文档没有名为 Local 的节点，只能通过本订阅的覆写发现并连接测试 SOCKS。
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{
		Config:         "rules: ['MATCH,REJECT']",
		CustomOverride: previewConfig(upstream.Port, "127.0.0.1"),
		Name:           "Local",
		Revision:       "override-offline",
		URL:            target.URL,
		Timeout:        1000,
	})
	if !reply.OK || accepted.Load() == 0 || e.state != "stopped" {
		t.Fatalf("未在断开状态使用覆写节点测速：%+v", reply)
	}
}
