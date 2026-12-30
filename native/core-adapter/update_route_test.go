package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"testing"
	"time"

	"github.com/metacubex/mihomo/common/utils"
)

func TestUpdateDownloadRouteUsesCurrentAvailableNode(t *testing.T) {
	endpoint, _ := egressLocalEndpoints(t, nil)
	target, err := url.Parse(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	proxyPort, accepted := egressHTTPProxy(t)
	engine := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: http, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: First, type: select, proxies: [DIRECT,A]}, {name: Second, type: select, proxies: [A,DIRECT]}]\nrules: ['MATCH,DIRECT']", proxyPort))
	if route := engine.updateDownloadRoute(endpoint); route.System || route.ProxyDial != nil {
		t.Fatal("默认策略组选中 DIRECT 时不应伪装为代理节点")
	}
	featureCall(t, engine, "core.select", map[string]any{"group": "Second", "name": "A"})
	dial := engine.updateDownloadRoute(endpoint).ProxyDial
	if dial == nil {
		t.Fatal("未选择当前有可用节点的策略组")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	conn, err := dial(ctx, "tcp", target.Host)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	if accepted.Load() != 1 {
		t.Fatal("下载没有走选中的 Mihomo 代理实例")
	}
	featureCall(t, engine, "core.mode", map[string]any{"mode": "global"})
	featureCall(t, engine, "core.select", map[string]any{"group": "GLOBAL", "name": "DIRECT"})
	if engine.updateDownloadRoute(endpoint).ProxyDial != nil {
		t.Fatal("全局选择 DIRECT 时不应沿用旧策略组")
	}
	featureCall(t, engine, "core.select", map[string]any{"group": "GLOBAL", "name": "A"})
	if engine.updateDownloadRoute(endpoint).ProxyDial == nil {
		t.Fatal("全局实际代理节点应可用于下载")
	}

	// 写入一次真实失败状态，验证随后下载会跳过已知不可用节点。
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	unavailable := "http://" + listener.Addr().String()
	_ = listener.Close()
	engine.settings.TestURL = unavailable
	checkCtx, stopCheck := context.WithTimeout(context.Background(), time.Second)
	defer stopCheck()
	if _, err := allProxies()["A"].URLTest(checkCtx, unavailable, utils.IntRanges[uint16]{}); err == nil {
		t.Fatal("测试节点应记录连通性失败")
	}
	if engine.updateDownloadRoute(endpoint).ProxyDial != nil {
		t.Fatal("测速已报告不可用的节点不应先尝试下载")
	}
	featureCall(t, engine, "core.stop", nil)
	if route := engine.updateDownloadRoute(endpoint); route.System || route.ProxyDial != nil {
		t.Fatal("停核时应使用直连")
	}
}
