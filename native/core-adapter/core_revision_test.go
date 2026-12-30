package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/component/profile/cachefile"
	C "github.com/metacubex/mihomo/constant"
	"go.yaml.in/yaml/v3"
)

func snapshotGroupFixture(t testing.TB, count int) map[string]C.Proxy {
	t.Helper()
	var config strings.Builder
	config.WriteString("proxies:\n")
	var names []string
	for i := 0; i < count; i++ {
		name := fmt.Sprintf("节点%03d", i)
		fmt.Fprintf(&config, "  - {name: %s, type: socks5, server: 127.0.0.1, port: 1080}\n", name)
		names = append(names, name)
	}
	config.WriteString("proxy-groups:\n")
	for _, kind := range []string{"select", "fallback", "url-test", "load-balance"} {
		fmt.Fprintf(&config, "  - {name: %s, type: %s, proxies: [%s], url: 'http://127.0.0.1/', interval: 0}\n", kind, kind, strings.Join(names, ", "))
	}
	parsed, err := parseCoreConfig([]byte(config.String()))
	if err != nil {
		t.Fatal(err)
	}
	return parsed.Proxies
}

// 负载均衡组按目标选择出口，没有固定的当前节点。
func TestSnapshotGroupMatchesMihomo(t *testing.T) {
	proxies := snapshotGroupFixture(t, 5)
	for name, proxy := range proxies {
		if !isGroup(proxy.Type()) {
			continue
		}
		encoded, err := proxy.Adapter().MarshalJSON()
		if err != nil {
			t.Fatal(err)
		}
		want := ProxyGroup{Name: name}
		if err := json.Unmarshal(encoded, &want); err != nil {
			t.Fatal(err)
		}
		_, want.Selectable = proxy.Adapter().(outboundgroup.SelectAble)
		want.Members = make([]ProxyGroupMember, len(want.All))
		for i, member := range want.All {
			kind := "node"
			switch member {
			case "DIRECT", "REJECT":
				kind = "builtin"
			case "select", "fallback", "url-test", "load-balance":
				kind = "group"
			}
			want.Members[i] = ProxyGroupMember{Name: member, Type: proxies[member].Type().String(), Kind: kind}
		}
		if got := snapshotProxyGroup(name, proxy); !reflect.DeepEqual(got, want) {
			t.Fatalf("分组 %s 快照不一致：got %+v want %+v", name, got, want)
		}
	}
}

func BenchmarkSnapshotProxyGroup(b *testing.B) {
	group := snapshotGroupFixture(b, 256)["select"]
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = snapshotProxyGroup("select", group)
	}
}

func TestNewDefaultsAndRetiredOverrideMigrationPreserveExplicitFalse(t *testing.T) {
	defaults := defaultSettings()
	if defaults.TCPConcurrent == nil || !*defaults.TCPConcurrent || defaults.UnifiedDelay == nil || !*defaults.UnifiedDelay {
		t.Fatal("新用户默认优化开关未开启")
	}
	directory := t.TempDir()
	data, _ := json.Marshal(map[string]any{"tcpConcurrent": false, "unifiedDelay": false, "overrides": map[string]any{"global-ua": "old-agent", "external-controller": "127.0.0.1:9999", "secret": "old-secret", "external-controller-cors": map[string]any{}, "keep-alive-idle": 0}})
	os.WriteFile(filepath.Join(directory, "core-settings.json"), data, 0600)
	loaded, err := loadSettings(directory)
	if err != nil || loaded.TCPConcurrent == nil || *loaded.TCPConcurrent || loaded.UnifiedDelay == nil || *loaded.UnifiedDelay || len(loaded.Overrides) != len(defaults.Overrides)+1 || loaded.Overrides["keep-alive-idle"] != float64(0) || loaded.SubscriptionUserAgent != defaults.SubscriptionUserAgent {
		t.Fatalf("旧配置迁移覆盖了用户 false 或 UA：%+v %v", loaded, err)
	}
	for _, key := range []string{"global-client-fingerprint", "global-ua", "external-controller", "secret", "external-controller-cors", "external-controller-unix", "external-controller-tls", "external-controller-pipe"} {
		if _, err := cleanCoreOverrides(map[string]any{key: nil}); err == nil {
			t.Fatalf("退役控制器/UA仍可覆写：%s", key)
		}
	}
	loaded.Overrides["unknown-typo"] = true
	data, _ = json.Marshal(loaded)
	os.WriteFile(filepath.Join(directory, "core-settings.json"), data, 0600)
	if _, err := loadSettings(directory); err == nil {
		t.Fatal("迁移把其他未知字段也静默删除了")
	}
}

// 测试按平台确定隧道是否由系统 VPN 管理，
// 避免把意外的接口错误误判为不支持该功能。
func systemManagedTunnelForTest() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "ios" || runtime.GOOS == "android"
}

func TestTunPreferencesAreStagedValidatedAndOldSyncDoesNotEraseThem(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "before-tun-settings")
	settings := map[string]any{"stack": "mixed", "mtu": 1400, "autoRoute": false, "autoDetectInterface": false, "strictRoute": true, "dnsHijack": []any{"any:53", "tcp://any:53"}}
	reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"tun": settings}})
	if systemManagedTunnelForTest() {
		if reply.OK || reply.Error == nil || reply.Error.Code != "UNSUPPORTED_TUN_SETTINGS" ||
			e.settings.Tun != nil || e.appliedSettings.Tun != nil || e.settingsReconnectLocked() || e.generation != 1 {
			t.Fatalf("系统托管的隧道接受了桌面设置或被重启：%+v", reply)
		}
		assertEcho(t, connection, "after-rejected-tun-settings")
	} else {
		if !reply.OK || !e.settingsReconnectLocked() || e.generation != 1 || tunActive() || e.appliedSettings.Tun != nil {
			t.Fatalf("TUN 保存误开启网卡或提前应用：%+v", reply)
		}
		assertEcho(t, connection, "after-tun-settings")
		options := desktopTunOptions(e.settings.Tun)
		if options.MTU != 1400 || options.AutoRoute || options.AutoDetectInterface || !options.StrictRoute || len(options.DNSHijack) != 2 {
			t.Fatal("保存的TUN参数未接入实际参数构造器")
		}
		normalized, _, _ := e.normalizeSettings(e.sourceConfig, e.mode, e.allowLAN, e.port, e.settings)
		var raw map[string]any
		yaml.Unmarshal(normalized, &raw)
		if raw["tun"].(map[string]any)["enable"] != false || raw["tun"].(map[string]any)["mtu"] != 1400 {
			t.Fatal("TUN覆写绕过应用开关或未纳入候选")
		}
	}
	legacy := completeSettingsForTest(e.settings)
	delete(legacy, "tun")
	reply = featureCall(t, e, "settings.sync", map[string]any{"settings": legacy})
	expected := optionsMapForTest(settings)
	if systemManagedTunnelForTest() {
		expected = nil
	}
	if !reply.OK || !reflect.DeepEqual(e.settings.Tun, expected) {
		t.Fatalf("旧12项同步改变了当前平台的 TUN 设置：%+v", reply)
	}
	for _, bad := range []map[string]any{{"enable": true}, {"fileDescriptor": 3}, {"mtu": 100}, {"stack": "mips"}, {"dnsHijack": []any{"http://any:53"}}} {
		if featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"tun": bad}}).OK {
			t.Fatal("非法TUN设置通过")
		}
		assertEcho(t, connection, "after-invalid-tun")
	}
}

func TestRenderedTunStackUsesYAMLValues(t *testing.T) {
	e := previewEngine(t)
	for _, tt := range []struct {
		name  string
		stack string
		want  string
	}{
		{name: "default", want: "gvisor"},
		{name: "system", stack: "system", want: "system"},
		{name: "gvisor", stack: "gvisor", want: "gvisor"},
		{name: "mixed", stack: "mixed", want: "mixed"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			settings := e.settings
			if tt.stack != "" {
				settings.Tun = map[string]any{"stack": tt.stack}
			}
			result, err := e.validateProfileLocked("rules: ['MATCH,DIRECT']\n", "rule", settings, true, true)
			if err != nil {
				t.Fatal(err)
			}
			var final struct {
				Tun struct {
					Stack string `yaml:"stack"`
				} `yaml:"tun"`
			}
			if err := yaml.Unmarshal([]byte(result.Config), &final); err != nil {
				t.Fatal(err)
			}
			if final.Tun.Stack != tt.want {
				t.Fatalf("最终配置的 tun.stack = %q，期望 %q", final.Tun.Stack, tt.want)
			}
		})
	}
}

func optionsMapForTest(value map[string]any) map[string]any {
	data, _ := json.Marshal(value)
	var result map[string]any
	json.Unmarshal(data, &result)
	return result
}

func TestBoundedFileLogsAreRedactedAndFailuresDoNotStopRuntime(t *testing.T) {
	e := previewEngine(t)
	for i := 0; i < 1200; i++ {
		e.appendLog("warning", strings.Repeat("x", 1800)+" https://name:private-password@private.example/path?token=private-token")
	}
	for _, name := range []string{"core.log", "core.log.1"} {
		data, err := os.ReadFile(filepath.Join(e.dataDir, "logs", name))
		if err != nil || len(data) > maxCoreLogBytes || bytes.Contains(data, []byte("private-password")) || bytes.Contains(data, []byte("private-token")) {
			t.Fatalf("日志未滚动或泄漏凭据：%s %v", name, err)
		}
	}
	if reply := featureCall(t, e, "logs.clear", nil); !reply.OK {
		t.Fatal(reply.Error)
	}
	if _, err := os.Stat(filepath.Join(e.dataDir, "logs", "core.log.1")); !os.IsNotExist(err) {
		t.Fatal("清空日志未清旧文件")
	}
	failing := previewEngine(t)
	os.Remove(filepath.Join(failing.dataDir, "logs", "core.log"))
	os.Remove(filepath.Join(failing.dataDir, "logs"))
	os.WriteFile(filepath.Join(failing.dataDir, "logs"), []byte("blocked"), 0600)
	failing.appendLog("error", "real-memory-log")
	if failing.logs.ordered.Len() != 1 || failing.logFileError == "" || failing.state != "stopped" {
		t.Fatal("磁盘失败阻断内存日志或生命周期")
	}
	deleted := previewEngine(t)
	os.Remove(filepath.Join(deleted.dataDir, "logs", "core.log"))
	os.Remove(filepath.Join(deleted.dataDir, "logs"))
	deleted.appendLog("warning", "late-log-after-directory-removal")
	if _, err := os.Stat(filepath.Join(deleted.dataDir, "logs")); !os.IsNotExist(err) {
		t.Fatal("迟到日志重新创建了已清理的目录")
	}
	live := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	connection := connectSocks(t, startEcho(t), live.port)
	defer connection.Close()
	assertEcho(t, connection, "before-log-disk-failure")
	live.logWriteMu.Lock()
	os.Remove(filepath.Join(live.dataDir, "logs", "core.log"))
	os.Mkdir(filepath.Join(live.dataDir, "logs", "core.log"), 0700)
	live.logWriteMu.Unlock()
	live.appendLog("error", "logging-failure-keeps-forwarding")
	if live.logFileError == "" || live.state != "running" || live.generation != 1 {
		t.Fatal("日志文件失败改变了活动核心")
	}
	assertEcho(t, connection, "after-log-disk-failure")
}

func TestSwitchProfileDropsOnlyThePreviousProfilesSelections(t *testing.T) {
	// 切换订阅前固定第二个出口，用于检查手动选择是否跨订阅生效。
	first, second := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer health.Close()
	config := fmt.Sprintf("proxies: [{name: First, type: socks5, server: 127.0.0.1, port: %d}, {name: Second, type: socks5, server: 127.0.0.1, port: %d}]\n"+
		"proxy-groups: [{name: Manual, type: select, proxies: [First, Second]}, {name: Auto, type: url-test, url: %q, proxies: [First, Second], interval: 0}, {name: Backup, type: fallback, url: %q, proxies: [First, Second], interval: 0}]\nrules: ['MATCH,Manual']\n", first.port, second.port, health.URL, health.URL)
	engine := featureEngine(t, config)
	for _, next := range []string{config, strings.Replace(config, "MATCH,Manual", "MATCH,Backup", 1)} {
		for _, group := range []string{"Manual", "Auto", "Backup"} {
			if reply := featureCall(t, engine, "core.select", map[string]string{"group": group, "name": "Second"}); !reply.OK {
				t.Fatal(reply.Error)
			}
		}
		if got := restorableSelections()["Backup"]; got != "Second" {
			t.Fatalf("故障转移组预选未生效：%q", got)
		}
		generation := engine.generation
		reply := featureCall(t, engine, "core.start", StartOptions{Config: next, Revision: "other", RefreshRevision: engine.revision, SwitchProfile: true, ConfirmReconnect: true})
		if !reply.OK {
			t.Fatal(reply.Error)
		}
		selections := restorableSelections()
		if currentSelections()["Manual"] != "First" || selections["Manual"] != "" || selections["Auto"] != "" || selections["Backup"] != "" {
			t.Fatalf("另一订阅继承了旧的固定选择：%+v", selections)
		}
		if next == config && engine.generation != generation {
			t.Fatal("相同配置切换订阅不需要重建内核")
		}
	}
}

func TestCustomGroupSwitchToURLTestDropsOnlyFormerManualSelection(t *testing.T) {
	first, second := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer health.Close()
	config := fmt.Sprintf(`proxies:
  - {name: First, type: socks5, server: 127.0.0.1, port: %d}
  - {name: Second, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: Parent, type: select, proxies: [First, Custom]}
  - {name: Custom, type: select, proxies: [First, Second], empty-fallback: REJECT}
  - {name: Other, type: url-test, proxies: [First, Second], url: %q, interval: 300}
rules: ['MATCH,Parent']
`, first.port, second.port, health.URL)
	e := featureEngine(t, config)
	for group, member := range map[string]string{"Custom": "Second", "Other": "Second", "Parent": "Custom"} {
		if reply := featureCall(t, e, "core.select", map[string]string{"group": group, "name": member}); !reply.OK {
			t.Fatal(reply.Error)
		}
	}
	auto := strings.Replace(config, "Custom, type: select", fmt.Sprintf("Custom, type: url-test, url: %q, interval: 300", health.URL), 1)
	if reply := featureCall(t, e, "core.start", StartOptions{Config: auto, Revision: "auto", RefreshRevision: e.revision, ConfirmReconnect: true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if allProxies()["Custom"].Type() != C.URLTest {
		t.Fatal("保存后内核未切换至自动选择")
	}
	if saved := restorableSelections(); saved["Custom"] != "" || saved["Parent"] != "Custom" || saved["Other"] != "Second" {
		t.Fatalf("切换自动组时错误地恢复或移除了选择：%v", saved)
	}
	if reply := featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "manual", RefreshRevision: e.revision, ConfirmReconnect: true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if allProxies()["Custom"].Type() != C.Selector || currentSelections()["Custom"] != "First" {
		t.Fatal("切回手动后应按原始成员顺序选择首个节点")
	}
}

func TestAutomaticGroupsStayAutomaticAfterReconnectWhileSelectorIsPreserved(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadPort := probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer health.Close()
	configuration := fmt.Sprintf("ipv6: false\nproxies: [{name: Dead, type: socks5, server: 127.0.0.1, port: %d}, {name: B, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups:\n  - {name: Auto, type: url-test, url: '%s', proxies: [Dead, B], interval: 0}\n  - {name: Backup, type: fallback, url: '%s', proxies: [Dead, B], interval: 0}\n  - {name: Pick, type: select, proxies: [B, Auto, Backup]}\nrules: ['MATCH,Pick']\n", deadPort, upstream.Port, health.URL, health.URL)
	e := featureEngine(t, configuration)
	markAndWait := func() {
		t.Helper()
		if reply := featureCall(t, e, "core.delay", map[string]any{"name": "Dead", "url": health.URL, "timeout": 100}); reply.OK {
			t.Fatal("受控失败节点未真实失败")
		}
		if reply := featureCall(t, e, "core.delay", map[string]any{"name": "B", "url": health.URL, "timeout": 1000}); !reply.OK {
			t.Fatal(reply.Error)
		}
		// Mihomo v1.19.35 的 URLTest.fast 选择缓存有效期为 10 秒。
		deadline := time.Now().Add(12 * time.Second)
		for currentSelections()["Auto"] != "B" && time.Now().Before(deadline) {
			time.Sleep(20 * time.Millisecond)
		}
		if currentSelections()["Auto"] != "B" || currentSelections()["Backup"] != "B" {
			t.Fatal("真实健康测试没有驱动自动组选择可用节点")
		}
	}
	markAndWait()
	snapshot := e.snapshotLocked()
	foundDead := false
	for _, node := range snapshot.Nodes {
		if node.Name == "Dead" {
			foundDead = true
		}
	}
	if !foundDead {
		t.Fatal("失败节点被快照隐藏")
	}
	for _, group := range snapshot.Groups {
		if group.Name == "Auto" || group.Name == "Backup" {
			if len(group.All) != 2 || group.All[0] != "Dead" || group.All[1] != "B" {
				t.Fatal("自动组因节点失败丢失原顺序成员", group)
			}
		}
	}
	if _, exists := restorableSelections()["Auto"]; exists {
		t.Fatal("自动当前结果被当成显式选择")
	}
	featureCall(t, e, "core.select", map[string]string{"group": "Pick", "name": "B"})
	featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ipv6": true}})
	if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration, Revision: "automatic-next", ConfirmReconnect: true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	for _, name := range []string{"Auto", "Backup"} {
		data, _ := allProxies()[name].Adapter().MarshalJSON()
		var group struct {
			Fixed string `json:"fixed"`
		}
		json.Unmarshal(data, &group)
		if group.Fixed != "" {
			t.Fatalf("%s 自动结果被重连 Set 固定：%s", name, group.Fixed)
		}
	}
	if currentSelections()["Pick"] != "B" {
		t.Fatal("用户selector选择未保留")
	}
	markAndWait()
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "after-automatic-reconnect")
}

func TestModeAppliesToConnectionsAndKeepsSystemProxy(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	e := featureEngine(t, "rules: ['MATCH,REJECT']\n")
	featureCall(t, e, "core.mode", map[string]string{"mode": "direct"})
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "before-mode")
	featureCall(t, e, "core.mode", map[string]string{"mode": "rule"})
	var proxyCalls int
	e.systemProxySetter = func(enabled bool, port int) error {
		proxyCalls++
		if port != e.port {
			return fmt.Errorf("系统代理使用了错误端口")
		}
		return nil
	}
	if reply := featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	generation := e.generation
	transport := &http.Transport{Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", e.port)}), DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: time.Second}
	request := func() bool {
		response, err := client.Get(target.URL)
		if err != nil {
			return false
		}
		defer response.Body.Close()
		return response.StatusCode == 204
	}
	if request() {
		t.Fatal("rule 模式未执行实际 REJECT 规则")
	}
	assertModeConnectionClosed(t, connection)
	featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "DIRECT"})
	featureCall(t, e, "core.mode", map[string]string{"mode": "global"})
	if !request() {
		t.Fatal("global 模式没有实际经 GLOBAL 直连")
	}
	globalConnection := connectSocks(t, startEcho(t), e.port)
	defer globalConnection.Close()
	assertEcho(t, globalConnection, "after-global-mode")
	featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "REJECT"})
	if request() {
		t.Fatal("global 模式没有执行 GLOBAL 的实际选择")
	}
	assertModeConnectionClosed(t, globalConnection)
	featureCall(t, e, "core.mode", map[string]string{"mode": "direct"})
	if !request() || e.generation != generation || !e.systemProxy || proxyCalls != 1 || tunActive() {
		t.Fatal("出站模式没有真实生效或被错误关联到代理/TUN生命周期")
	}
	if reply := featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": false}); !reply.OK || proxyCalls != 2 {
		t.Fatal(reply.Error)
	}
}

func TestPortFallbackIsExplicitAndOccupiedHTTPOrSocksKeepOldConnections(t *testing.T) {
	for _, kind := range []string{"default-mixed", "http", "socks", "socks-udp"} {
		t.Run(kind, func(t *testing.T) {
			var blocker interface{ Close() error }
			port := freeFeaturePort(t)
			address := fmt.Sprintf("127.0.0.1:%d", port)
			if kind == "socks-udp" {
				packet, err := net.ListenPacket("udp4", address)
				if err != nil {
					t.Fatal(err)
				}
				blocker = packet
			} else {
				listener, err := net.Listen("tcp", address)
				if err != nil {
					t.Fatal(err)
				}
				blocker = listener
			}
			defer blocker.Close()
			configuration := "rules: ['MATCH,DIRECT']\n"
			var e *Engine
			if kind == "default-mixed" {
				e = previewEngine(t)
				e.port = port
				defer e.Invoke("core.stop", "{}")
				if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration}); !reply.OK {
					t.Fatal(reply.Error)
				}
				snapshot := e.snapshotLocked()
				if snapshot.PortFallback == nil || snapshot.PortFallback.Requested != port || snapshot.PortFallback.Actual != e.port || e.port == port {
					t.Fatal("真实默认端口退让没有明确元数据")
				}
				if !reflect.DeepEqual(snapshot.PortFallback, e.snapshotLocked().PortFallback) {
					t.Fatal("同一运行代次的退让提示不稳定")
				}
				return
			}
			e = featureEngine(t, configuration)
			connection := connectSocks(t, startEcho(t), e.port)
			defer connection.Close()
			assertEcho(t, connection, "before-port-conflict")
			ports := map[string]any{"mixed": e.port, "http": 0, "socks": 0, "redir": 0, "tproxy": 0}
			field := kind
			if kind == "socks-udp" {
				field = "socks"
			}
			ports[field] = port
			if reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ports": ports}}); !reply.OK {
				t.Fatal(reply.Error)
			}
			generation, current := e.generation, e.current
			reply := featureCall(t, e, "core.start", StartOptions{Config: configuration, ConfirmReconnect: true})
			if reply.OK || reply.Error.Code != "PORT_IN_USE" || !strings.Contains(reply.Error.Message, field) || e.generation != generation || e.current != current || e.state != "running" {
				t.Fatalf("显式%s冲突关闭了旧服务或误报成功：%+v", kind, reply)
			}
			assertEcho(t, connection, "after-port-conflict")
		})
	}
}

func TestStartCanRetryAfterLatePortConflict(t *testing.T) {
	for _, kind := range []string{"混合代理", "DNS"} {
		t.Run(kind, func(t *testing.T) {
			mixedPort := freeFeaturePort(t)
			blockedPort := mixedPort
			e := previewEngine(t)
			if kind == "DNS" {
				for blockedPort == mixedPort {
					blockedPort = freeFeaturePort(t)
				}
				e.settings.DNS = map[string]any{"listen": fmt.Sprintf("127.0.0.1:%d", blockedPort)}
			}
			defer e.Invoke("core.stop", "{}")
			var held net.PacketConn
			e.SetValidator(func([]byte) error {
				// 模拟 UDP 端口在预检通过后、监听建立前被占用。
				var err error
				held, err = net.ListenPacket("udp", fmt.Sprintf("127.0.0.1:%d", blockedPort))
				if err == nil {
					t.Cleanup(func() { _ = held.Close() })
				}
				return err
			})
			before := e.snapshotLocked()
			options := StartOptions{Config: "rules: ['MATCH,DIRECT']\n", Port: &mixedPort}
			reply := featureCall(t, e, "core.start", options)
			if kind == "DNS" && systemManagedTunnelForTest() {
				// 不支持的外部监听应在进入端口抢占阶段前失败。修正设置后，同一实例可以重试。
				if reply.OK || reply.Error == nil || reply.Error.Code != "UNSUPPORTED_DNS_LISTENER" || reply.Error.Retryable ||
					held != nil || e.state != "stopped" || e.generation != before.Generation || e.port != before.Port ||
					len(e.localListeners) != 0 || e.dnsListener != nil {
					t.Fatalf("托管 DNS 预检失败后状态异常：%+v", reply)
				}
				e.SetValidator(nil)
				e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
				if retry := featureCall(t, e, "core.start", options); !retry.OK || e.state != "running" || e.lastError != "" || e.dnsListener != nil {
					t.Fatalf("恢复系统托管 DNS 后无法重新启动：%+v", retry)
				}
				return
			}
			if reply.OK || reply.Error == nil || reply.Error.Code != "PORT_IN_USE" || !reply.Error.Retryable ||
				!strings.Contains(reply.Error.Message, fmt.Sprint(blockedPort)) {
				t.Fatalf("应明确报告发生冲突的端口：%+v", reply)
			}
			if !featureCall(t, e, "core.snapshot", nil).OK || e.state != "stopped" || e.generation != before.Generation ||
				e.port != before.Port || len(e.localListeners) != 0 || e.dnsListener != nil {
				t.Fatal("启动失败留下了未提交的核心状态或监听")
			}
			if err := held.Close(); err != nil {
				t.Fatal(err)
			}
			e.SetValidator(nil)
			if reply := featureCall(t, e, "core.start", options); !reply.OK || e.state != "running" || e.lastError != "" {
				t.Fatalf("释放占用后未能通过同一个核心实例重新启动：%+v", reply)
			}
		})
	}
}

func TestSingleApplicationUserAgentKeepsExplicitProviderHeaders(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	var mu sync.Mutex
	headers := map[string]http.Header{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		headers[r.URL.Path] = r.Header.Clone()
		mu.Unlock()
		fmt.Fprintf(w, "proxies: [{name: '%s', type: socks5, server: 127.0.0.1, port: %d}]", strings.TrimPrefix(r.URL.Path, "/"), upstream.Port)
	}))
	defer server.Close()
	e := previewEngine(t)
	e.settings.SubscriptionUserAgent = "Nodex-Unique-Agent/1"
	configuration := fmt.Sprintf("proxy-providers:\n  app-agent: {type: http, url: '%s/default', interval: 0}\n  explicit-agent: {type: http, url: '%s/explicit', interval: 0, header: {User-Agent: [Provider-Explicit/1], Authorization: [Bearer-local-fixture]}}\nproxy-groups: [{name: Pick, type: select, use: [app-agent, explicit-agent]}]\nrules: ['MATCH,Pick']\n", server.URL, server.URL)
	defer func() { e.Invoke("core.stop", "{}"); cachefile.Cache().Close() }()
	if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration}); !reply.OK {
		t.Fatal(reply.Error)
	}
	mu.Lock()
	defer mu.Unlock()
	if headers["/default"].Get("User-Agent") != "Nodex-Unique-Agent/1" || headers["/explicit"].Get("User-Agent") != "Provider-Explicit/1" || headers["/explicit"].Get("Authorization") != "Bearer-local-fixture" {
		t.Fatal("唯一UA未生效或覆盖了provider显式头")
	}
}
