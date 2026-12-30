package coreadapter

import (
	"slices"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
)

// Mihomo 会跳过不支持 UDP 的出口，继续检查后面的规则。用户明确指定了域名
// 出口时，这会让同一网站的 TCP 走代理、QUIC 却命中订阅里的 DIRECT。
// 保留原始规则的禁用开关和命中计数，只阻止这类隐式改道。
type localDomainRule struct {
	C.RuleWrapper
	target C.Proxy
}

func (r *localDomainRule) rejectUnsupportedUDP(meta *C.Metadata) bool {
	if meta.NetWork != C.UDP || r.target.SupportUDP() {
		return false
	}
	// PASS 和重匹配是用户明确选择的控制流。策略组可以随时换成员，不能缓存其能力。
	for current, depth := r.target, 0; current != nil && depth < 128; depth++ {
		if current.Type() == C.Pass || current.Type() == C.Rematch {
			return false
		}
		current = current.Unwrap(meta, false)
	}
	return true
}

func (r *localDomainRule) Match(meta *C.Metadata, helper C.RuleMatchHelper) (bool, string) {
	matched, name := r.RuleWrapper.Match(meta, helper)
	if matched && r.rejectUnsupportedUDP(meta) {
		return true, "REJECT"
	}
	return matched, name
}

// 仅处理客户端合成的本地前缀。订阅、脚本和手写 YAML 按各自的规则顺序及语义匹配。
// 热更新可能复用规则实例。先解除旧前缀的保护，避免前缀缩短后影响订阅中的同名规则。
func protectLocalDomainRules(rules []C.Rule, proxies map[string]C.Proxy, count int) {
	for i, rule := range rules {
		if previous, ok := rule.(*localDomainRule); ok {
			rule = previous.RuleWrapper
			rules[i] = rule
		}
		if i >= count {
			continue
		}
		switch rule.RuleType() {
		case C.Domain, C.DomainSuffix, C.DomainKeyword, C.DomainRegex, C.DomainWildcard:
			wrapped, ok := rule.(C.RuleWrapper)
			if target := proxies[rule.Adapter()]; ok && target != nil {
				rules[i] = &localDomainRule{RuleWrapper: wrapped, target: target}
			}
		}
	}
}

func (e *Engine) updateLocalRuleBoundaryLocked(count int) {
	if count == e.localRuleCount {
		return
	}
	// 最终 YAML 相同也可能只是规则来源变了。不能原地写入转发线程正在读取的切片。
	rules := slices.Clone(e.current.Rules)
	protectLocalDomainRules(rules, e.current.Proxies, count)
	tunnel.UpdateRules(rules, e.current.SubRules, e.current.RuleProviders)
	e.current.Rules = rules
	e.localRuleCount = count
}
