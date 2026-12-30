package coreadapter

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestRoutingScriptSyntaxCompilesWithoutExecuting(t *testing.T) {
	engine := &Engine{}
	// 顶层异常、死循环、未定义 main 都不妨碍语法合法的草稿保存在全局脚本列表中。
	for _, source := range []string{"", `throw new Error("不可执行")`, "while (true) {}", "const label = '有效';"} {
		payload, _ := json.Marshal(map[string]string{"source": source})
		response := engine.Invoke("core.rules.scriptSyntax", string(payload))
		if !strings.Contains(response, `"valid":true`) {
			t.Fatalf("仅编译即失败: %s", response)
		}
	}
	for _, payload := range []string{`{"source":"function main(c) {\n const = 0;\n}"}`, `{}`, `{"source":null}`,
		`{"source":"` + strings.Repeat("a", 128*1024+1) + `"}`} {
		response := engine.Invoke("core.rules.scriptSyntax", payload)
		if !strings.Contains(response, `"code":"ROUTING_SCRIPT_SYNTAX"`) {
			t.Fatalf("未拒绝无效输入：%s", response)
		}
		if strings.Contains(payload, "const = 0") && !strings.Contains(response, "routing.js:2") {
			t.Fatalf("未定位实际语法错误行：%s", response)
		}
	}
}

func TestRoutingScriptOfflineWithoutEngineLock(t *testing.T) {
	// 配置编辑可在断开连接时进行；即使另一个操作持有引擎锁，也能独立完成预览。
	engine := &Engine{}
	engine.mu.Lock()
	defer engine.mu.Unlock()
	const payload = `{"source":"function main(config, options){ config.rules.push('MATCH,DIRECT'); return config }","options":{},"config":{"proxy-groups":[],"rule-providers":{},"rules":[]}}`
	done := make(chan string, 1)
	go func() { done <- engine.Invoke("core.rules.script", payload) }()
	select {
	case raw := <-done:
		var response struct {
			OK   bool
			Data struct{ Rules []string }
		}
		if err := json.Unmarshal([]byte(raw), &response); err != nil || !response.OK ||
			len(response.Data.Rules) != 1 || response.Data.Rules[0] != "MATCH,DIRECT" {
			t.Fatalf("路由脚本 RPC 响应错误: %s", raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("离线脚本依赖引擎运行锁")
	}
}
