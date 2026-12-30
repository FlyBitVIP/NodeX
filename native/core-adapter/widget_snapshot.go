package coreadapter

import (
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

type widgetSnapshot struct {
	Running      bool   `json:"running"`
	Up           int64  `json:"up"`
	Down         int64  `json:"down"`
	Mode         string `json:"mode"`
	Node         string `json:"node,omitempty"`
	SelectedNode string `json:"selectedNode,omitempty"`
}

// 桌面小组件只读取 Mihomo 最近一秒的速率及当前选择，避免枚举连接、测速记录和所有策略组。
func (e *Engine) widgetSnapshotLocked(payload string) (widgetSnapshot, error) {
	var options struct {
		Group string `json:"group"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return widgetSnapshot{}, err
	}
	snapshot := widgetSnapshot{Running: e.state == "running", Mode: e.mode}
	if !snapshot.Running {
		return snapshot, nil
	}
	snapshot.Up, snapshot.Down = statistic.DefaultManager.Now()
	proxies := allProxies()
	displayGroup := options.Group
	if proxy := proxies[displayGroup]; proxy == nil || !isGroup(proxy.Type()) {
		displayGroup = e.widgetRuleTargetLocked()
	}
	// 记录节点页所选组的具体节点。即使全局组指向 DIRECT，或流量走直连，该选择仍有效。
	displayNode := widgetSelectedNode(proxies, displayGroup)
	if proxy := proxies[displayNode]; proxy != nil && !isBuiltinProxy(proxy) {
		snapshot.SelectedNode = displayNode
	}
	if e.mode == "direct" {
		snapshot.Node = "DIRECT"
		return snapshot, nil
	}
	target := "GLOBAL"
	if e.mode != "global" {
		target = options.Group
		if proxy := proxies[target]; proxy == nil || !isGroup(proxy.Type()) || builtInGlobal(proxy) {
			target = e.widgetRuleTargetLocked()
		}
	}
	if target == displayGroup {
		snapshot.Node = displayNode
	} else {
		snapshot.Node = widgetSelectedNode(proxies, target)
	}
	return snapshot, nil
}

// 规则模式的出口随请求而变。没有明确的展示组时，只使用当前生效的兜底规则。
func (e *Engine) widgetRuleTargetLocked() string {
	if e.current == nil {
		return ""
	}
	for _, rule := range e.current.Rules {
		if rule.RuleType() != C.MATCH {
			continue
		}
		if wrapper, ok := rule.(C.RuleWrapper); ok && wrapper.IsDisabled() {
			continue
		}
		return rule.Adapter()
	}
	return ""
}

// 读取自动组此刻的选择。均衡组和多跳组没有可唯一显示的节点，保留为空。
func widgetSelectedNode(proxies map[string]C.Proxy, name string) string {
	for depth := 0; name != "" && depth < len(proxies); depth++ {
		proxy := proxies[name]
		if proxy == nil {
			break
		}
		if !isGroup(proxy.Type()) {
			return name
		}
		if proxy.Type() == C.LoadBalance || proxy.Type() == C.Relay {
			break
		}
		selection, ok := proxy.Adapter().(interface{ Now() string })
		if !ok {
			break
		}
		name = selection.Now()
	}
	return ""
}
