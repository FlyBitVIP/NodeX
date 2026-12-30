package coreadapter

import (
	"context"
	"encoding/json"

	"nodex/core-adapter/internal/rulescript"
)

// 路由脚本只计算待预览的配置；不持有 Engine 的互斥锁，也不读取或改变运行实例。
func runRoutingScript(payload string) (json.RawMessage, error) {
	out, err := rulescript.Run(context.Background(), payload)
	if err != nil {
		return nil, failure("ROUTING_SCRIPT_FAILED", err.Error(), false)
	}
	return out, nil
}

func checkRoutingScriptSyntax(payload string) (any, error) {
	if err := rulescript.CheckSyntax(context.Background(), payload); err != nil {
		return nil, failure("ROUTING_SCRIPT_SYNTAX", err.Error(), false)
	}
	return map[string]bool{"valid": true}, nil
}
