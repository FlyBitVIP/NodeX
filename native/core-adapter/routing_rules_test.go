package coreadapter

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"testing"
	"time"
)

func TestFinalRulesReadRealMixedHTTPSubRuleHits(t *testing.T) {
	const config = `sub-rules:
  local: ['IP-CIDR,127.0.0.0/8,DIRECT,no-resolve']
rules:
  - 'DOMAIN,unused.invalid,DIRECT'
  - 'SUB-RULE,(NETWORK,tcp),local'
  - 'MATCH,REJECT'
`
	e := featureEngine(t, config)
	// HTTP 和 SOCKS 共用 Mixed 端口，但使用不同的入站处理器。
	// HTTP 系统代理请求命中的规则序号通过客户端 JSON 接口读取。
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "matched")
	}))
	t.Cleanup(target.Close)
	proxy := &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(e.port))}
	transport := &http.Transport{Proxy: http.ProxyURL(proxy), DisableKeepAlives: true}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second}

	read := func(expected string) {
		t.Helper()
		reply := featureCall(t, e, "core.rules.get", map[string]string{"revision": e.revision})
		if !reply.OK {
			t.Fatalf("读取命中次数失败：%+v", reply.Error)
		}
		expectedRules := []routingRuleHit{{0, false, "0"}, {1, false, expected}, {2, false, "0"}}
		actual, _ := json.Marshal(reply.Data)
		var got []routingRuleHit
		if err := json.Unmarshal(actual, &got); err != nil || !reflect.DeepEqual(got, expectedRules) {
			t.Fatalf("规则命中次数 = %v，期望 %v，解析错误：%v", got, expectedRules, err)
		}
	}
	request := func() {
		t.Helper()
		response, err := client.Get(target.URL)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != http.StatusOK || string(body) != "matched" {
			t.Fatalf("HTTP 状态 = %d，正文 = %q，读取错误：%v", response.StatusCode, body, err)
		}
	}

	read("0")
	request()
	read("1")
	for _, step := range []struct{ mode, hits string }{{"direct", "1"}, {"global", "1"}, {"rule", "2"}} {
		if reply := featureCall(t, e, "core.mode", map[string]string{"mode": step.mode}); !reply.OK {
			t.Fatalf("切换模式 %s 失败：%+v", step.mode, reply.Error)
		}
		request()
		read(step.hits)
	}
}

func TestFinalRulesReadRealHitsAndToggleInPlace(t *testing.T) {
	const first = "rules: ['IP-CIDR,127.0.0.0/8,DIRECT,no-resolve', 'MATCH,DIRECT']\n"
	e := featureEngine(t, first)
	origin := e.revision
	port, generation := e.port, e.generation
	target := startEcho(t)
	existing := connectSocks(t, target, port)
	defer existing.Close()
	assertEcho(t, existing, "hits first rule")
	request := func(method, revision string, index int, disabled bool) (any, error) {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{"revision": revision, "index": index, "disabled": disabled})
		return e.invoke(method, string(raw))
	}
	read := func(revision string) []routingRuleHit {
		t.Helper()
		payload, err := request("core.rules.get", revision, 0, false)
		if err != nil {
			t.Fatal(err)
		}
		return payload.([]routingRuleHit)
	}
	if got := read(origin); !reflect.DeepEqual(got, []routingRuleHit{{0, false, "1"}, {1, false, "0"}}) {
		t.Fatal("首次 TCP 应由 Mihomo 命中第一条规则", got)
	}
	if _, err := request("core.rules.set", "other", 0, true); err == nil {
		t.Fatal("接受了旧版本的规则序号")
	}
	if _, err := request("core.rules.set", origin, 0, true); err != nil {
		t.Fatal(err)
	}
	assertEcho(t, existing, "existing connection stays")
	nextConnection := connectSocks(t, target, port)
	assertEcho(t, nextConnection, "hits fallback")
	nextConnection.Close()
	if got := read(origin); !reflect.DeepEqual(got, []routingRuleHit{{0, true, "1"}, {1, false, "1"}}) || e.generation != generation {
		t.Fatal("新 TCP 未转由兜底规则，或开关导致重连", got)
	}
	handoff, err := e.ExportHandoff()
	if err != nil || !reflect.DeepEqual(handoff.Start.DisabledRuleIndices, []int{0}) {
		t.Fatal("宿主迁移缺少已关闭的规则", err, handoff.Start.DisabledRuleIndices)
	}

	const refreshed = "rules: ['DOMAIN,another.invalid,DIRECT', 'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve', 'MATCH,DIRECT', 'MATCH,DIRECT']\n"
	raw, _ := json.Marshal(StartOptions{Config: refreshed, Port: &port, Revision: "rules-after-refresh", RefreshRevision: origin,
		DisabledRuleIndices: []int{1}})
	if _, err := e.invoke("core.start", string(raw)); err != nil {
		t.Fatal(err)
	}
	assertEcho(t, existing, "reload keeps established TCP")
	if got := read("rules-after-refresh"); !reflect.DeepEqual(got, []routingRuleHit{{0, false, "0"}, {1, true, "1"}, {2, false, "1"}, {3, false, "0"}}) || e.generation != generation {
		t.Fatal("热更新未按新序号保留原规则开关或真实命中次数", got)
	}
	afterRefresh := connectSocks(t, target, port)
	assertEcho(t, afterRefresh, "counts continue after rule refresh")
	afterRefresh.Close()
	if got := read("rules-after-refresh"); !reflect.DeepEqual(got, []routingRuleHit{{0, false, "0"}, {1, true, "1"}, {2, false, "2"}, {3, false, "0"}}) {
		t.Fatal("热更新后未继续统计真实命中次数", got)
	}
	existing.Close()
	if _, err := e.invoke("core.stop", "{}"); err != nil {
		t.Fatal(err)
	}
	raw, _ = json.Marshal(handoff.Start)
	if _, err := e.invoke("core.start", string(raw)); err != nil {
		t.Fatal(err)
	}
	restarted := connectSocks(t, target, e.port)
	defer restarted.Close()
	assertEcho(t, restarted, "cold start keeps disabled rule")
	if got := read(origin); !reflect.DeepEqual(got, []routingRuleHit{{0, true, "0"}, {1, false, "1"}}) {
		t.Fatal("冷启动未恢复已关闭的规则，或未重新统计", got)
	}
}
