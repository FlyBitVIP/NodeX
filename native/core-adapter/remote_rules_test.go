package coreadapter

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

func TestRemoteRuleSubscriptionCachesRetainLastGoodIndependently(t *testing.T) {
	var response atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if response.Load() < 0 {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		fmt.Fprintf(w, "payload:\n  - version-%d.example.test\n", response.Load())
	}))
	defer provider.Close()
	engine := NewEngine()
	if err := engine.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	query := func(profileID string) map[string]any {
		return map[string]any{"profileId": profileID, "name": "same-source", "url": provider.URL,
			"behavior": "domain", "format": "yaml", "interval": 60}
	}
	prepare := func(profileID string) Reply {
		return featureCall(t, engine, "resources.prepareRule", query(profileID))
	}
	status := func(profileID string) Resource {
		item := query("")
		delete(item, "profileId")
		reply := featureCall(t, engine, "resources.ruleStatus", map[string]any{"profileId": profileID, "providers": []any{item}})
		if !reply.OK {
			t.Fatalf("读取规则缓存状态失败：%+v", reply.Error)
		}
		var resources []Resource
		raw, err := json.Marshal(reply.Data)
		if err != nil || json.Unmarshal(raw, &resources) != nil || len(resources) != 1 {
			t.Fatalf("规则缓存状态回复无效：%s", raw)
		}
		return resources[0]
	}
	response.Store(1)
	if reply := prepare(""); !reply.OK {
		t.Fatalf("写入迁移前的规则缓存失败：%+v", reply.Error)
	}
	if legacy := status("profile-b"); legacy.Size == 0 || legacy.UpdatedAt == "" {
		t.Fatal("升级后丢失旧缓存状态")
	}
	response.Store(20)
	if reply := prepare("profile-a"); !reply.OK {
		t.Fatalf("下载订阅专用规则缓存失败：%+v", reply.Error)
	}
	updated, legacy := status("profile-a"), status("profile-b")
	if updated.Size <= legacy.Size {
		t.Fatal("不同订阅使用了同一个活动规则缓存")
	}
	response.Store(-1)
	if reply := prepare("profile-a"); reply.OK || status("profile-a") != updated || status("profile-b") != legacy {
		t.Fatal("远程下载失败覆盖了最后可用缓存")
	}
}

func remoteRuleCachePath(t *testing.T, e *Engine, name string) string {
	t.Helper()
	p, ok := unwrapProvider(e.current.RuleProviders[name]).(interface{ Vehicle() P.Vehicle })
	if !ok {
		t.Fatalf("规则集 %s 未使用可下载的 Mihomo provider", name)
	}
	path := p.Vehicle().Path()
	relative, err := filepath.Rel(e.dataDir, path)
	if err != nil || filepath.Dir(relative) != "providers" || filepath.Ext(relative) != ".cache" {
		t.Fatalf("缓存位置未约束到运行目录：%s, %v", relative, err)
	}
	return path
}

func TestRemoteRuleCacheUsesNativeProviderIdentity(t *testing.T) {
	pathFor := func(name, url, header, format, submittedPath string) string {
		t.Helper()
		attrs := map[string]any{"type": "http", "behavior": "domain", "format": format, "url": url,
			"header": map[string]any{"authorization": []string{header}}, "path": submittedPath}
		raw := map[string]any{"rule-providers": map[string]any{name: attrs}}
		if err := normalizeProviderPaths(raw, "rule-providers"); err != nil {
			t.Fatal(err)
		}
		return attrs["path"].(string)
	}
	const firstURL = "https://rules.example.test/first"
	path := pathFor("one", firstURL, "test-one", "yaml", "../../other")
	if path != pathFor("one", firstURL, "test-one", "yaml", "different-provider") ||
		!strings.HasPrefix(path, "providers/") || strings.Contains(path, "..") {
		t.Fatal("缓存不应接受外部指定的路径")
	}
	for _, changed := range []string{
		pathFor("two", firstURL, "test-one", "yaml", ""),
		pathFor("one", "https://rules.example.test/next", "test-one", "yaml", ""),
		pathFor("one", firstURL, "test-two", "yaml", ""),
		pathFor("one", firstURL, "test-one", "text", ""),
	} {
		if path == changed {
			t.Fatal("不同来源或格式意外复用规则缓存")
		}
	}
}

func TestScopedRemoteRulesRefreshLeavesForwardingAndLastGoodRules(t *testing.T) {
	var domainsVersion, classicalVersion, requests atomic.Int32
	var failed atomic.Bool
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if failed.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-rules" ||
			strings.Join(r.Header.Values("Accept"), ",") != "application/yaml,text/plain" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/domains":
			fmt.Fprintf(w, "payload:\n  - domains-%d.example.test\n", domainsVersion.Load())
		case "/classical":
			fmt.Fprintf(w, "DOMAIN,classical-%d.example.test\n", classicalVersion.Load())
		default:
			http.NotFound(w, r)
		}
	}))
	defer remote.Close()
	// 使用与前端生成的 HTTP provider 相同的配置字段，包括 Stash 的多值请求头。
	configuration := fmt.Sprintf(`
rule-providers:
  domains:
    type: http
    url: '%[1]s/domains'
    behavior: domain
    format: yaml
    interval: 0
    size-limit: 16777216
    header:
      authorization: ['Bearer test-rules']
      accept: ['application/yaml', 'text/plain']
  classical:
    type: http
    url: '%[1]s/classical'
    behavior: classical
    format: text
    interval: 0
    size-limit: 16777216
    header:
      authorization: ['Bearer test-rules']
      accept: ['application/yaml', 'text/plain']
rules: ['RULE-SET,domains,REJECT', 'RULE-SET,classical,REJECT', 'MATCH,DIRECT']
`, remote.URL)
	e := featureEngine(t, configuration)
	bind := StartOptions{Config: configuration, ProfileID: "test-subscription", Revision: "feature",
		SwitchProfile: true, ConfirmReconnect: true}
	if associated := featureCall(t, e, "core.start", bind); !associated.OK {
		t.Fatalf("测试订阅关联失败：%+v", associated.Error)
	}
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	assertEcho(t, conn, "before-rule-refresh")
	generation := e.generation
	matches := func(provider, host string) bool {
		return e.current.RuleProviders[provider].Match(&C.Metadata{Host: host}, C.RuleMatchHelper{})
	}
	if !matches("domains", "domains-0.example.test") || !matches("classical", "classical-0.example.test") {
		t.Fatal("规则集初始请求头或内容不生效")
	}
	beforeRejected := requests.Load()
	for _, invalid := range []struct {
		input map[string]string
		code  string
	}{
		{map[string]string{"id": "rule:domains", "profileId": "test-subscription"}, "INVALID_REQUEST"},
		{map[string]string{"id": "geo:ASN", "profileId": "test-subscription", "expectedRevision": "feature"}, "INVALID_REQUEST"},
		{map[string]string{"id": "rule:domains", "profileId": "other-subscription", "expectedRevision": "feature"}, "STALE_OPERATION"},
		{map[string]string{"id": "rule:domains", "profileId": "test-subscription", "expectedRevision": "old"}, "STALE_OPERATION"},
	} {
		reply := featureCall(t, e, "resources.update", invalid.input)
		if reply.OK || reply.Error.Code != invalid.code {
			t.Fatalf("无效或过期规则更新未拒绝：%+v", reply)
		}
	}
	if requests.Load() != beforeRejected {
		t.Fatal("已拒绝更新仍发起了下载")
	}
	domainsVersion.Store(1)
	classicalVersion.Store(1)
	providerRequest := func(name string) map[string]string {
		return map[string]string{"id": "rule:" + name, "profileId": "test-subscription", "expectedRevision": "feature"}
	}
	for _, name := range []string{"domains", "classical"} {
		reply := featureCall(t, e, "resources.update", providerRequest(name))
		if !reply.OK {
			t.Fatalf("手动更新失败：%+v", reply.Error)
		}
		view := reply.Data.(map[string]any)
		if view["kind"] != "rule" || view["reloadedGeneration"] != nil || view["updating"] != false ||
			!matches(name, name+"-1.example.test") || matches(name, name+"-0.example.test") {
			t.Fatalf("手动更新没有原地替换规则：%+v", view)
		}
	}
	assertEcho(t, conn, "after-rule-refresh")
	cache := remoteRuleCachePath(t, e, "domains")
	failed.Store(true)
	reply := featureCall(t, e, "resources.update", providerRequest("domains"))
	if reply.OK || reply.Error.Code != "RESOURCE_UPDATE_FAILED" {
		t.Fatalf("下载失败处理错误：%+v", reply)
	}
	data, err := os.ReadFile(cache)
	if err != nil || !strings.Contains(string(data), "domains-1.example.test") || !matches("domains", "domains-1.example.test") {
		t.Fatalf("未保留上一次成功的缓存和匹配结果：%v", err)
	}
	if e.generation != generation || e.resourceUpdates != 0 {
		t.Fatal("规则更新重启了核心或没有释放更新占用")
	}
	assertEcho(t, conn, "after-failed-rule-refresh")
}

func TestRemoteRuleProviderUsesMihomoScheduledRefresh(t *testing.T) {
	var requests atomic.Int32
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			_, _ = io.WriteString(w, "initial.example.test\n")
			return
		}
		_, _ = io.WriteString(w, "scheduled.example.test\n")
	}))
	defer remote.Close()
	e := featureEngine(t, fmt.Sprintf(`
rule-providers:
  timed: {type: http, url: '%s', behavior: domain, format: text, interval: 1}
rules: ['RULE-SET,timed,REJECT', 'MATCH,DIRECT']
`, remote.URL))
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	generation := e.generation
	cache := remoteRuleCachePath(t, e, "timed")
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(cache); err == nil && string(data) == "scheduled.example.test\n" {
			if requests.Load() < 2 || e.generation != generation {
				t.Fatal("定时更新没有下载新规则，或重启了核心")
			}
			assertEcho(t, conn, "after-scheduled-rule-refresh")
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("未观察到 Mihomo 定时更新，下载次数 %d", requests.Load())
}
