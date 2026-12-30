package coreadapter

import (
	"maps"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	C "github.com/metacubex/mihomo/constant"
)

type proxySelectionResult struct {
	Group      string  `json:"group"`
	Now        string  `json:"now"`
	Fixed      *string `json:"fixed,omitempty"`
	Revision   string  `json:"revision"`
	InstanceID string  `json:"instanceId"`
	Generation uint64  `json:"generation"`
}

// 后台切换只返回当前策略组的实际出口，连接明细、测速历史和其他分组留给正常轮询。
func (e *Engine) selectionResultLocked(group, name string, proxy C.Proxy) proxySelectionResult {
	result := proxySelectionResult{Group: group, Now: name, Revision: e.revision, InstanceID: e.instanceID, Generation: e.generation}
	adapter := proxy.Adapter()
	if selection, ok := adapter.(interface{ Now() string }); ok {
		result.Now = selection.Now()
	}
	if automatic, ok := adapter.(interface{ NodexFixed() string }); ok {
		// 与快照一致，在获取实际出口后读取固定项。故障转移可能已清除失效的选择。
		fixed := automatic.NodexFixed()
		result.Fixed = &fixed
	}
	return result
}

func currentSelections() map[string]string {
	result := map[string]string{}
	for name, proxy := range allProxies() {
		if now, ok := proxy.Adapter().(interface{ Now() string }); ok {
			result[name] = now.Now()
		}
	}
	return result
}

// 自动组的 Now 是观察结果，不代表用户固定选择。只有 selector 或内核公开的
// fixed 非空才可恢复，否则 Set(Now) 会使 url-test/fallback 失去自动选择语义。
func restorableSelections() map[string]string {
	result := map[string]string{}
	for name, proxy := range allProxies() {
		if proxy.Type() == C.Selector {
			if selector, ok := proxy.Adapter().(interface{ NodexSelected() string }); ok {
				if selected := selector.NodexSelected(); hasGroupMember(proxy, selected) {
					result[name] = selected
				}
			}
			continue
		}
		if automatic, ok := proxy.Adapter().(interface {
			Now() string
			NodexFixed() string
		}); ok {
			// 故障转移组可在解析当前出口时清除不再健康的手动选择。
			// 只恢复仍是直接成员的固定项，不能把健康检查选中的 Now 保存下来。
			automatic.Now()
			if selected := automatic.NodexFixed(); hasGroupMember(proxy, selected) {
				result[name] = selected
			}
		}
	}
	return result
}

// 同订阅重建时，内核也会恢复旧的选择。记录旧组类型，区分手动组的选中项和
// 用户明确固定的自动组出口，不跨重启持有旧代理对象。
type reconnectSelections struct {
	choices map[string]string
	manual  []string
}

func captureReconnectSelections(choices map[string]string) reconnectSelections {
	saved := reconnectSelections{choices: choices}
	proxies := allProxies()
	for name := range choices {
		if proxy := proxies[name]; proxy != nil && proxy.Type() == C.Selector {
			saved.manual = append(saved.manual, name)
		}
	}
	return saved
}

func (s reconnectSelections) forProxies(proxies map[string]C.Proxy) map[string]string {
	var filtered map[string]string
	for _, name := range s.manual {
		if proxy := proxies[name]; proxy != nil && proxy.Type() == C.URLTest {
			// 仅修改新配置的恢复副本，确保启动失败后可恢复旧手动组的选择。
			if filtered == nil {
				filtered = maps.Clone(s.choices)
			}
			delete(filtered, name)
		}
	}
	if filtered != nil {
		return filtered
	}
	return s.choices
}

func directGroupMembers(proxy C.Proxy) []C.Proxy {
	if group, ok := proxy.Adapter().(interface{ NodexMembers() []C.Proxy }); ok {
		return group.NodexMembers()
	}
	if group, ok := proxy.Adapter().(outboundgroup.ProxyGroup); ok {
		return group.Proxies()
	}
	return nil
}

func hasGroupMember(proxy C.Proxy, name string) bool {
	return groupMember(proxy, name) != nil
}

func groupMember(proxy C.Proxy, name string) C.Proxy {
	if name == "" {
		return nil
	}
	for _, member := range directGroupMembers(proxy) {
		if member.Name() == name {
			return member
		}
	}
	return nil
}

// 清除 Mihomo 的 default-selected 后，selector 自行采用当前第一个真实成员。
// 只有显式保存且仍有效的成员可覆盖默认值，自动组依据健康检查结果选择成员。
func resetAndRestoreSelections(proxies map[string]C.Proxy, selections map[string]string, resetAutomatic, globalMode, syntheticGlobal bool) {
	for name, proxy := range proxies {
		if selector, ok := proxy.Adapter().(outboundgroup.SelectAble); ok && (proxy.Type() == C.Selector || resetAutomatic) {
			initial := ""
			// 复用同一运行图时不能先清空 GLOBAL 再补选，否则并发拨号会短暂落到 DIRECT。
			// 链式代理合成的 GLOBAL 对 Mihomo 是普通组，由合成方标识，保留用户手写的同名组。
			if name == "GLOBAL" && (syntheticGlobal || globalMode && builtInGlobal(proxy)) {
				initial = selections[name]
				if !hasGroupMember(proxy, initial) || validateGlobalSelectionWithProxies(proxies, initial) != nil {
					initial = defaultGlobalMember(proxies)
				}
			}
			selector.ForceSet(initial)
		}
	}
	applySelections(proxies, selections)
}

func applySelections(proxies map[string]C.Proxy, selections map[string]string) {
	for group, name := range selections {
		proxy := proxies[group]
		if proxy == nil || !hasGroupMember(proxy, name) || group == "GLOBAL" && validateGlobalSelectionWithProxies(proxies, name) != nil {
			continue
		}
		if selector, ok := proxy.Adapter().(outboundgroup.SelectAble); ok {
			_ = selector.Set(name)
		}
	}
}
