package coreadapter

import (
	"fmt"
	"reflect"

	C "github.com/metacubex/mihomo/constant"
	R "github.com/metacubex/mihomo/rules"
	RC "github.com/metacubex/mihomo/rules/common"
	RW "github.com/metacubex/mihomo/rules/wrapper"
	"github.com/metacubex/mihomo/tunnel"
	"go.yaml.in/yaml/v3"
)

// 只有最终配置的顶层 rules 变化时，复用现有节点、provider、TUN 与所有监听。
// 使用当前 Mihomo 的规则解析器和同一组运行对象；整份候选编译通过后一次性交换，
// 已建立的 TCP 继续原有路径，提交成功后刷新 UDP 路由。其它差异由完整配置提交处理。
func (e *Engine) refreshRoutingLocked(data []byte, disabled []int, localRuleCount int) (bool, error) {
	var previous, next map[string]any
	if e.current == nil || yaml.Unmarshal(e.activeConfig, &previous) != nil || yaml.Unmarshal(data, &next) != nil {
		return false, nil
	}
	oldRules, newRules := previous["rules"], next["rules"]
	if reflect.DeepEqual(oldRules, newRules) {
		if err := validateDisabledRoutingIndices(e.current.Rules, disabled); err != nil {
			return false, err
		}
		applied, err := e.refreshStaticNamesLocked(previous, next)
		if err == nil && applied {
			err = applyDisabledRoutingIndices(e.current.Rules, disabled)
			e.updateLocalRuleBoundaryLocked(localRuleCount)
		}
		return applied, err
	}
	lines, ok := newRules.([]any)
	if newRules != nil && !ok {
		return false, nil
	}
	delete(previous, "rules")
	delete(next, "rules")
	if !reflect.DeepEqual(previous, next) {
		return false, nil
	}

	// 其余配置未变，可以复用同一文本的 Mihomo 规则实例，保留原子命中计数。
	// 重复行按出现顺序逐一复用，避免多个开关和计数合并到同一实例。
	reusable := make(map[string][]C.Rule)
	if oldLines, ok := oldRules.([]any); ok && len(oldLines) == len(e.current.Rules) {
		for i, raw := range oldLines {
			if line, ok := raw.(string); ok {
				reusable[line] = append(reusable[line], e.current.Rules[i])
			}
		}
	}

	compiled := make([]C.Rule, 0, len(lines))
	for i, raw := range lines {
		line, ok := raw.(string)
		if !ok {
			return false, failure("INVALID_CONFIG", fmt.Sprintf("第 %d 条规则格式无效", i+1), false)
		}
		if existing := reusable[line]; len(existing) > 0 {
			compiled = append(compiled, existing[0])
			reusable[line] = existing[1:]
			continue
		}
		kind, payload, target, params := RC.ParseRulePayload(line, true)
		_, subRule := e.current.SubRules[target]
		if target == "" || (e.current.Proxies[target] == nil && !(kind == "SUB-RULE" && subRule)) {
			return false, failure("INVALID_CONFIG", fmt.Sprintf("第 %d 条规则的出口或子规则不存在", i+1), false)
		}
		rule, err := R.ParseRule(kind, payload, target, params, e.current.SubRules)
		if err != nil {
			return false, failure("INVALID_CONFIG", fmt.Sprintf("第 %d 条规则无法解析：%v", i+1, err), false)
		}
		for _, name := range rule.ProviderNames() {
			if e.current.RuleProviders[name] == nil {
				return false, failure("INVALID_CONFIG", fmt.Sprintf("第 %d 条规则引用了不存在的规则集", i+1), false)
			}
		}
		compiled = append(compiled, RW.NewRuleWrapper(rule))
	}
	if err := applyDisabledRoutingIndices(compiled, disabled); err != nil {
		return false, err
	}
	protectLocalDomainRules(compiled, e.current.Proxies, localRuleCount)
	e.localRuleCount = localRuleCount
	tunnel.UpdateRules(compiled, e.current.SubRules, e.current.RuleProviders)
	e.current.Rules = compiled
	return true, nil
}
