package rulescript

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func fixture(t *testing.T, source string) string {
	t.Helper()
	input := map[string]any{
		"source": source, "options": map[string]bool{"blockAds": true},
		"config": map[string]any{
			"proxy-groups":   []any{map[string]any{"name": "自动选择", "type": "url-test", "url": "https://private.invalid/test"}},
			"rule-providers": map[string]any{"Ads": map[string]any{"type": "http", "url": "https://private.invalid/name/token", "path": "private-file", "header": map[string]string{"authorization": "hidden"}}},
			"rules":          []string{"MATCH,自动选择"}, "secret": "hidden", "proxy-provider-names": []string{"机场"},
			"proxies": []any{map[string]string{"name": "测试", "type": "ss", "password": "hidden"}},
		},
	}
	b, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestScriptReturnsRoutingData(t *testing.T) {
	input := fixture(t, `function main(config, options) {
		if (!options.blockAds || config.proxies[0].name !== "测试" || config["proxy-provider-names"][0] !== "机场") throw "输入无效";
		if (config.secret || config.proxies[0].password || config["rule-providers"].Ads.header) throw "输入泄漏";
		if (config["proxy-groups"][0].url !== "nodex:stored-routing-url" || config["rule-providers"].Ads.url !== "nodex:stored-routing-url" ||
		    config["rule-providers"].Ads.path !== "nodex:stored-routing-path") throw "地址脱敏错误";
		config.rules.unshift("RULE-SET,Ads,REJECT");
		return config;
	}`)
	raw, err := Run(context.Background(), input)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]json.RawMessage
	if err := json.Unmarshal(raw, &out); err != nil || len(out) != 3 ||
		string(out["rules"]) != `["RULE-SET,Ads,REJECT","MATCH,自动选择"]` ||
		!strings.Contains(string(out["groups"]), "自动选择") || !strings.Contains(string(out["providers"]), "Ads") {
		t.Fatalf("错误的脚本结果 %s: %v", raw, err)
	}
}

func TestScriptIsolatedFromHostAndOtherRuns(t *testing.T) {
	input := fixture(t, `function main(config) {
		for (const key of ["fetch","XMLHttpRequest","WebSocket","require","process","std","os","Deno","Bun","setTimeout", "WebAssembly", "leaked"]) {
			if (typeof globalThis[key] !== "undefined") throw "意外的宿主接口 " + key;
		}
		globalThis.leaked = "私有状态";
		config.rules = ["MATCH,DIRECT"];
	}`)
	for i := 0; i < 2; i++ {
		raw, err := Run(context.Background(), input)
		if err != nil || !strings.Contains(string(raw), "MATCH,DIRECT") {
			t.Fatalf("运行 %d: %s, %v", i, raw, err)
		}
	}
}

func TestScriptExhaustionAndRecovery(t *testing.T) {
	if _, err := loadInterpreter(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, body string
		timeout    time.Duration
	}{
		{"循环", "for (;;) { try { for (;;) {} } catch (_) {} }", 300 * time.Millisecond},
		{"堆", "return new ArrayBuffer(200 * 1024 * 1024)", 2 * time.Second},
		{"栈", "function f() { return 1+f() } return f()", 2 * time.Second},
		{"输出", `config.rules = ["A".repeat(2100000)]`, 2 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), tc.timeout)
			defer cancel()
			before := time.Now()
			_, err := Run(ctx, fixture(t, "function main(config) {"+tc.body+"}"))
			if err == nil || time.Since(before) > 3*time.Second {
				t.Fatalf("超限脚本未及时失败: %v", err)
			}
			if tc.name == "循环" && !strings.Contains(err.Error(), "超时") {
				t.Fatalf("错误类型: %v", err)
			}
		})
	}
	if _, err := Run(context.Background(), fixture(t, "function main(config) { return config }")); err != nil {
		t.Fatal(err)
	}
}

func TestInvalidRoutingOutput(t *testing.T) {
	for _, source := range []string{
		`function main() { return {rules: []} }`,
		`async function main(config) { return config }`,
		`function main(config) { config.rules=["MATCH,DIRECT\n"]; return config }`,
		`function main(config) { config.rules=[null]; return config }`,
		`function main(config) { config.rules=Array(15001).fill("MATCH,DIRECT"); return config }`,
		`function main(config) { config["proxy-groups"]=[{name:"__proto__"}]; return config }`,
		"import x from 'os'; function main() {}",
	} {
		if _, err := Run(context.Background(), fixture(t, source)); err == nil {
			t.Fatalf("接受了无效脚本 %s", source)
		}
	}
}

func TestBoundedConcurrentScriptRuns(t *testing.T) {
	oneInstance <- struct{}{}
	defer func() { <-oneInstance }()
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond*50)
	defer cancel()
	input := fixture(t, "function main(config) { return config }")
	if _, err := Run(ctx, input); err == nil || !strings.Contains(err.Error(), "等待") {
		t.Fatalf("排队请求没有按预期取消: %v", err)
	}
	for i := 0; i < cap(requestSlots); i++ {
		requestSlots <- struct{}{}
		defer func() { <-requestSlots }()
	}
	if _, err := Run(context.Background(), input); err == nil || !strings.Contains(err.Error(), "队列已满") {
		t.Fatalf("过量请求没有按预期即时返回: %v", err)
	}
}
