package coreadapter

import (
	"errors"
	"slices"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/proxydialer"
	C "github.com/metacubex/mihomo/constant"
)

// entry 是唯一能直拨的物理入口，via 按入口到出口的顺序保存后续各跳。
type previewRoute struct {
	entry   map[string]any
	via     []map[string]any
	network string
	lookup  previewLookup
}

func (config *preparedPreviewConfig) route(name string, dns *previewBatchDNS, selections map[string]string) (previewRoute, error) {
	var route previewRoute
	seen := make(map[string]bool)
	for {
		if seen[name] {
			return previewRoute{}, failure("INVALID_CONFIG", "链式节点的前置代理存在循环引用", false)
		}
		seen[name] = true
		if len(route.via) > 0 && selections[name] != "" {
			// 仅承认预览明确选中的、且在这份配置中确实声明的直接成员。
			// 没有确定选择的自动组仍需要在线诊断，不能擅自猜一个出口。
			if !config.hasPreviewMember(name, selections[name]) {
				return previewRoute{}, failure("PREVIEW_UNSUPPORTED", "不能确认前置策略组的成员，请连接后再试", false)
			}
			name = selections[name]
			continue
		}
		node, network, lookup, err := config.node(name, dns)
		if err != nil {
			var api *APIError
			if len(route.via) > 0 && errors.As(err, &api) && api.Code == "NODE_NOT_FOUND" {
				return previewRoute{}, failure("PREVIEW_UNSUPPORTED", "前置代理不在静态节点中，请连接后测速", false)
			}
			return previewRoute{}, err
		}
		if !nonemptyPreviewValue(node["dialer-proxy"]) {
			route.entry, route.network, route.lookup = node, network, lookup
			break
		}
		parent, valid := node["dialer-proxy"].(string)
		if !valid || parent == "" {
			return previewRoute{}, failure("INVALID_CONFIG", "前置代理必须为节点名称", false)
		}
		route.via = append(route.via, node)
		name = parent
	}
	slices.Reverse(route.via)
	for _, node := range route.via {
		if node["type"] == "tuic" || node["type"] == "hysteria2" {
			return previewRoute{}, failure("PREVIEW_UNSUPPORTED", "该链路需要由前置代理建立 UDP 会话，请连接后再试", false)
		}
	}
	return route, nil
}

// TCP 与 QUIC 候选各自持有入口。只回收由本次测速创建的后续各跳。
func (route previewRoute) openExit(p C.Proxy) (C.Proxy, func(), error) {
	var opened []C.Proxy
	closeRoute := func() {
		for i := len(opened) - 1; i >= 0; i-- {
			_ = opened[i].Close()
		}
	}
	for _, hop := range route.via {
		// 与运行内核的 dialer-proxy 使用同一 Mihomo 拨号器；独立探测不计入转发流量。
		next, err := adapter.ParseProxy(hop, adapter.WithDialerForAPI(proxydialer.New(p, false)))
		if err != nil {
			closeRoute()
			return nil, nil, err
		}
		p = next
		opened = append(opened, p)
	}
	return p, closeRoute, nil
}
