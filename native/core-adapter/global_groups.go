package coreadapter

import (
	C "github.com/metacubex/mihomo/constant"
)

// 内核合成的 GLOBAL 以 DIRECT 开头。没有有效预选时，按其真实成员顺序
// 优先选可用的订阅组，再选具体节点，不展开子组，也不改变订阅自定义的 GLOBAL。
func defaultGlobalMember(proxies map[string]C.Proxy) string {
	members := directGroupMembers(proxies["GLOBAL"])
	for _, groups := range []bool{true, false} {
		for _, member := range members {
			if isGroup(member.Type()) != groups || isBuiltinProxy(member) {
				continue
			}
			if validateGlobalSelectionWithProxies(proxies, member.Name()) == nil {
				return member.Name()
			}
		}
	}
	return ""
}

// GLOBAL 委托前检查整组拨号依赖，包括自动切换的候选分支和节点的 dialer-proxy。
// 检查不调用 Set 或 Now，以免触发选择变更，
// 也不修改 provider、健康历史或已建立的连接。
func validateGlobalSelectionWithProxies(proxies map[string]C.Proxy, name string) error {
	visited := map[C.Proxy]bool{}
	var visit func(C.Proxy) error
	visit = func(proxy C.Proxy) error {
		if proxy == nil {
			// 成员存在性仍交给原 selector.Set；缺少的 dialer 也不凭空补建。
			return nil
		}
		if proxy.Name() == "GLOBAL" {
			return failure("GLOBAL_GROUP_CYCLE", "该出口通过策略组或节点拨号代理引用 GLOBAL，会形成循环，未修改当前选择", false)
		}
		if visited[proxy] {
			return nil
		}
		visited[proxy] = true
		if isGroup(proxy.Type()) {
			members, ok := proxy.Adapter().(interface{ Proxies() []C.Proxy })
			if !ok {
				return failure("GLOBAL_GROUP_UNVERIFIABLE", "当前策略组未提供可核验的出口成员，未修改全局选择", false)
			}
			for _, member := range members.Proxies() {
				if err := visit(member); err != nil {
					return err
				}
			}
		}
		if dialer := proxy.ProxyInfo().DialerProxy; dialer != "" {
			return visit(proxies[dialer])
		}
		return nil
	}
	return visit(proxies[name])
}
