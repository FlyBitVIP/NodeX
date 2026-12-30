package coreadapter

import (
	"context"
	"net"
	"time"

	"nodex/core-adapter/updater"

	C "github.com/metacubex/mihomo/constant"
)

type updateProxySelection struct {
	profile string
	group   string
}

func (e *Engine) updateDownloadRoute(address string) updater.DownloadRoute {
	e.mu.Lock()
	defer e.mu.Unlock()

	// 由实际运行状态决定，而不是界面尚未生效的开关值。
	if tunActive() {
		return updater.DownloadRoute{System: true}
	}
	if e.state != "running" {
		return updater.DownloadRoute{}
	}
	metadata, err := metadataForURL(address)
	if err != nil {
		return updater.DownloadRoute{}
	}
	group := ""
	if e.updateSelection.profile == e.traffic.profile {
		group = e.updateSelection.group
	}
	proxy := selectedUpdateProxy(allProxies(), e.mode, group, e.settings.TestURL, metadata)
	if proxy == nil {
		return updater.DownloadRoute{}
	}
	return updater.DownloadRoute{ProxyDial: func(ctx context.Context, _, address string) (net.Conn, error) {
		// 独占一个下载连接，保留域名让实际节点处理解析。连接失败时由更新器回退。
		target := &C.Metadata{NetWork: C.TCP}
		if err := target.SetRemoteAddress(address); err != nil {
			return nil, err
		}
		dialCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		return proxy.DialContext(dialCtx, target)
	}}
}

func selectedUpdateProxy(proxies map[string]C.Proxy, mode, selectedGroup, testURL string, metadata *C.Metadata) C.Proxy {
	var proxy C.Proxy
	if mode == "global" {
		proxy = proxies["GLOBAL"]
	} else {
		proxy = proxies[selectedGroup]
		if proxy == nil || !isGroup(proxy.Type()) {
			// 未选择过时，使用与节点页面默认显示一致的首个订阅组。
			group := ""
			for name, candidate := range proxies {
				if isGroup(candidate.Type()) && !builtInGlobal(candidate) && (group == "" || name < group) {
					group = name
				}
			}
			proxy = proxies[group]
		}
		if proxy == nil {
			proxy = proxies["GLOBAL"]
		}
	}

	// 自动组按 Mihomo 针对该域名的实际选择解开。内置直连、拒绝等不是代理节点。
	for depth := 0; proxy != nil && depth <= len(proxies); depth++ {
		if isGroup(proxy.Type()) {
			proxy = proxy.Unwrap(metadata, false)
			continue
		}
		if proxy.Type() > C.Dns && proxy.AliveForTestUrl(testURL) {
			return proxy
		}
		break
	}
	return nil
}
