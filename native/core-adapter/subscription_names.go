package coreadapter

import (
	"bytes"
	"fmt"
	"reflect"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/adapter/provider"
	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/tunnel"
	"go.yaml.in/yaml/v3"
)

// FBoard 把已用流量、到期时间嵌在订阅前几个节点的显示名称中。这些名称每次
// 拉取都可能变化。仅当节点数量、顺序、连接参数、组定义和其它配置全部相同时，
// 才在原内核内重新发布目录；含远程 provider 或跨节点拨号的复杂拓扑沿用完整应用。
func (e *Engine) refreshStaticNamesLocked(old, next map[string]any) (bool, error) {
	oldNodes, _ := old["proxies"].([]any)
	newNodes, _ := next["proxies"].([]any)
	oldGroups, _ := old["proxy-groups"].([]any)
	newGroups, _ := next["proxy-groups"].([]any)
	providers, _ := next["proxy-providers"].(map[string]any)
	if len(providers) != 0 || len(newNodes) == 0 || len(oldNodes) != len(newNodes) || len(oldGroups) != len(newGroups) || len(newGroups) > 128 {
		return false, nil
	}
	for _, key := range []string{"proxies", "proxy-groups"} {
		delete(old, key)
		delete(next, key)
	}
	if !reflect.DeepEqual(old, next) {
		return false, nil
	}
	rename := map[string]string{}
	for i, node := range newNodes {
		before, a := oldNodes[i].(map[string]any)
		after, b := node.(map[string]any)
		if !a || !b || after["dialer-proxy"] != nil {
			return false, nil
		}
		oldName, _ := before["name"].(string)
		newName, _ := after["name"].(string)
		before["name"] = newName // 比较的是此次解码出的副本，不改运行配置。
		if oldName == "" || newName == "" || !reflect.DeepEqual(before, after) {
			return false, nil
		}
		if oldName != newName {
			rename[oldName] = newName
		}
	}
	if len(rename) == 0 || len(rename) > 32 {
		return false, nil
	}
	// DNS 上游、NTP 和 rules 等配置均可按名称引用节点。
	// 存在此类依赖时执行完整解析，以保留规则和上游选路语义。
	external, err := yaml.Marshal(next)
	if err != nil {
		return false, err
	}
	for name := range rename {
		if bytes.Contains(external, []byte(name)) {
			return false, nil
		}
	}
	for i, group := range oldGroups {
		before, ok := group.(map[string]any)
		if !ok {
			return false, nil
		}
		members, _ := before["proxies"].([]any)
		for j, member := range members {
			name, ok := member.(string)
			if !ok {
				return false, nil
			}
			if replacement, ok := rename[name]; ok {
				members[j] = replacement
			}
		}
		if !reflect.DeepEqual(before, newGroups[i]) {
			return false, nil
		}
	}
	return true, e.publishRenamedNodesLocked(newNodes, newGroups, rename)
}

// 先完整构造替代目录。真实节点复用原适配器及其会话/测速历史，新的显示名称和
// 策略组使用 Mihomo 的协议解析器和组构造器。任何预备错误均不触碰正在转发的目录。
func (e *Engine) publishRenamedNodesLocked(nodes, groups []any, rename map[string]string) error {
	names := map[string]bool{}
	for _, name := range rename {
		names[name] = true
	}
	catalog := map[string]C.Proxy{}
	for _, name := range []string{"DIRECT", "REJECT", "REJECT-DROP", "COMPATIBLE", "PASS", "PASS-RULE"} {
		catalog[name] = e.current.Proxies[name]
	}
	order := []string{"DIRECT", "REJECT"}
	allNames := make([]string, 0, len(nodes))
	providers := map[string]P.ProxyProvider{}
	var created []C.Proxy
	committed := false
	// 预备阶段可能已建好部分节点或健康检查。失败只回收本次新建的对象，不动原目录的会话。
	defer func() {
		if !committed {
			closeConfigProviders(&config.Config{Providers: providers})
			for _, p := range created {
				_ = p.Close()
			}
		}
	}()
	for _, item := range nodes {
		node := item.(map[string]any)
		name := node["name"].(string)
		if catalog[name] != nil {
			return failure("INVALID_CONFIG", "订阅含有重复节点名称", false)
		}
		proxy := e.current.Proxies[name]
		if names[name] || proxy == nil {
			var err error
			proxy, err = adapter.ParseProxy(node, adapter.WithTunnelForAPI(tunnel.Tunnel))
			if err != nil {
				return failure("INVALID_CONFIG", fmt.Sprintf("节点 %s 配置无效：%v", name, err), false)
			}
			created = append(created, proxy)
			if err := installNodeEntryRetry(proxy, node, tunnel.Tunnel); err != nil {
				return failure("INVALID_CONFIG", fmt.Sprintf("节点 %s 无法配置入口拨号：%v", name, err), false)
			}
		}
		catalog[name] = proxy
		order = append(order, name)
		allNames = append(allNames, name)
	}
	pending := make([]map[string]any, 0, len(groups))
	for _, item := range groups {
		group := item.(map[string]any)
		pending = append(pending, group)
		order = append(order, group["name"].(string))
	}
	// 原始组定义已经由 Mihomo 验证。按依赖就绪顺序重建嵌套组，保留订阅的展示顺序。
	for len(pending) > 0 {
		remaining := make([]map[string]any, 0, len(pending))
		for _, group := range pending {
			ready := true
			members, _ := group["proxies"].([]any)
			for _, member := range members {
				name, _ := member.(string)
				if catalog[name] == nil {
					ready = false
					break
				}
			}
			if !ready {
				remaining = append(remaining, group)
				continue
			}
			groupName := group["name"].(string)
			if catalog[groupName] != nil {
				return failure("INVALID_CONFIG", "节点与策略组名称重复", false)
			}
			result, err := outboundgroup.ParseProxyGroup(group, catalog, providers, allNames, nil)
			if err != nil {
				return failure("INVALID_CONFIG", fmt.Sprintf("策略组 %s 配置无效：%v", groupName, err), false)
			}
			catalog[groupName] = adapter.NewProxy(result)
		}
		if len(remaining) == len(pending) {
			return failure("INVALID_CONFIG", "策略组成员缺失或形成循环引用", false)
		}
		pending = remaining
	}
	members := make([]C.Proxy, 0, len(order))
	for _, name := range order {
		members = append(members, catalog[name])
	}
	defaultProvider, err := provider.NewCompatibleProvider(provider.ReservedName, members, provider.NewHealthCheck(members, "", 5000, 0, true, nil))
	if err != nil {
		return err
	}
	providers[provider.ReservedName] = defaultProvider
	if catalog["GLOBAL"] == nil {
		global, err := outboundgroup.NewSelector(outboundgroup.GroupCommonOption{Name: "GLOBAL"}, outboundgroup.SelectorOption{}, catalog["COMPATIBLE"], []P.ProxyProvider{defaultProvider})
		if err != nil {
			return err
		}
		catalog["GLOBAL"] = adapter.NewProxy(global)
	}
	choices := restorableSelections()
	for group, name := range choices {
		if replacement, ok := rename[name]; ok {
			choices[group] = replacement
		}
	}
	for _, p := range providers {
		if err := p.Initial(); err != nil {
			return err
		}
	}
	resetAndRestoreSelections(catalog, choices, false, e.mode == "global", false)
	previous := e.current.Providers
	tunnel.UpdateProxies(catalog, providers)
	e.current.Proxies, e.current.Providers = catalog, providers
	publishProxyIndex(catalog, providers)
	if scope := e.dnsScope.Load(); scope != nil && scope.nodes != nil {
		index := scope.nodes
		index.mu.Lock()
		index.static, index.providers, index.names = catalog, providers, nil
		index.mu.Unlock()
	}
	committed = true
	closeConfigProviders(&config.Config{Providers: previous})
	return nil
}
