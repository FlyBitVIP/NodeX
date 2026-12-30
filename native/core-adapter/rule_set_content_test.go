package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	P "github.com/metacubex/mihomo/constant/provider"
	ruleprovider "github.com/metacubex/mihomo/rules/provider"
)

func readRuleSetTestPage(t *testing.T, e *Engine, query any) ruleSetContentPage {
	t.Helper()
	reply := featureCall(t, e, "resources.ruleContents", query)
	if !reply.OK {
		t.Fatalf("读取规则内容失败：%+v", reply.Error)
	}
	raw, err := json.Marshal(reply.Data)
	if err != nil {
		t.Fatal(err)
	}
	var page ruleSetContentPage
	if err := json.Unmarshal(raw, &page); err != nil {
		t.Fatal(err)
	}
	return page
}

func TestBuiltInRuleUsesBundleOfflineThenUpdatesLiveAndRetainsCache(t *testing.T) {
	var requests atomic.Int32
	var invalid atomic.Bool
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		if invalid.Load() {
			_, _ = fmt.Fprintln(w, "<html>不是规则集</html>")
			return
		}
		_, _ = fmt.Fprint(w, "+.fresh.test\napi.secondary.test\n")
	}))
	defer remote.Close()
	const name = "nodex-preset-fixture"
	source := fmt.Sprintf(`
rule-providers:
  %s:
    type: inline
    behavior: domain
    format: text
    payload: ['+.bundled.test']
    x-nodex-builtin-source: %q
rules:
  - 'RULE-SET,%s,REJECT'
  - 'MATCH,DIRECT'
`, name, remote.URL, name)
	e := featureEngine(t, source)
	request := map[string]any{
		"builtIn": true, "profileId": "remote-preview", "name": name, "url": remote.URL,
		"behavior": "domain", "format": "text", "fallback": []string{"+.bundled.test"},
	}
	startingGeneration := e.generation
	outbound := func(host string) string {
		return readRoutingTrace(t, e, routingTraceOptions{Host: host}).Outbound
	}
	bundle := readRuleSetTestPage(t, e, request)
	if bundle.Source != "bundle" || !reflect.DeepEqual(bundle.Entries, []string{"+.bundled.test"}) ||
		outbound("child.bundled.test") != "REJECT" || outbound("fresh.test") != "DIRECT" || requests.Load() != 0 {
		t.Fatalf("离线内置规则没有与实际路由一致：%+v", bundle)
	}
	if reply := featureCall(t, e, "resources.prepareRule", request); !reply.OK {
		t.Fatalf("内置规则下载失败：%+v", reply.Error)
	}
	cache := readRuleSetTestPage(t, e, request)
	if cache.Source != "cache" || cache.Count != 2 || cache.UpdatedAt == "" ||
		outbound("foo.fresh.test") != "REJECT" || outbound("child.bundled.test") != "DIRECT" ||
		e.generation != startingGeneration {
		t.Fatalf("新规则没有在当前内核立即生效：%+v", cache)
	}
	invalid.Store(true)
	if reply := featureCall(t, e, "resources.prepareRule", request); reply.OK {
		t.Fatalf("非法响应意外通过检查：%+v", reply)
	}
	if after := readRuleSetTestPage(t, e, request); !reflect.DeepEqual(cache, after) || outbound("fresh.test") != "REJECT" {
		t.Fatalf("失败的更新覆盖了规则：%+v", after)
	}
	if stop := featureCall(t, e, "core.stop", struct{}{}); !stop.OK {
		t.Fatalf("停止失败：%+v", stop.Error)
	}
	remote.Close()
	if start := featureCall(t, e, "core.start", StartOptions{Config: source, Revision: "restart"}); !start.OK {
		t.Fatalf("离线重启失败：%+v", start.Error)
	}
	if outbound("fresh.test") != "REJECT" {
		t.Fatal("重启后没有使用最近成功下载的规则")
	}
}

func TestRuleSetContentReadsScopedMRSAndPaginates(t *testing.T) {
	var source strings.Builder
	for index := range 103 {
		fmt.Fprintf(&source, "+.entry-%03d.test\n", index)
	}
	var packed bytes.Buffer
	if err := ruleprovider.ConvertToMrs([]byte(source.String()), P.Domain, P.TextRule, &packed); err != nil {
		t.Fatal(err)
	}
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") != "Bearer no-ui-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write(packed.Bytes())
	}))
	defer remote.Close()
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	query := map[string]any{"profileId": "one", "name": "binary",
		"url": remote.URL, "behavior": "domain", "format": "mrs", "headers": map[string]string{"Authorization": "Bearer no-ui-token"}}
	if reply := featureCall(t, e, "resources.prepareRule", query); !reply.OK {
		t.Fatalf("MRS 下载失败：%+v", reply.Error)
	}
	first := readRuleSetTestPage(t, e, query)
	query["offset"] = 100
	second := readRuleSetTestPage(t, e, query)
	if first.Count != 103 || second.Count != 103 || len(first.Entries) != 100 || len(second.Entries) != 3 ||
		second.Offset != 100 || first.Source != "cache" {
		t.Fatalf("MRS 分页不正确：第一页 %d，第二页 %+v", len(first.Entries), second)
	}
	for _, item := range append(first.Entries, second.Entries...) {
		if !strings.HasPrefix(item, "+.entry-") || !strings.HasSuffix(item, ".test") {
			t.Fatalf("官方解码输出异常：%q", item)
		}
	}
	data, _ := json.Marshal(first)
	if bytes.Contains(data, []byte("no-ui-token")) || bytes.Contains(data, []byte(remote.URL)) {
		t.Fatal("规则预览不能返回 URL 和鉴权凭据")
	}
	query["profileId"] = "different"
	if reply := featureCall(t, e, "resources.ruleContents", query); reply.OK || reply.Error.Code != "REMOTE_RULE_CACHE_MISSING" {
		t.Fatalf("规则预览意外读出其他订阅的数据：%+v", reply)
	}
}
