package coreadapter

import (
	"context"
	"fmt"

	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
)

// 有明确目标时直接使用该协议实例。其余辅助请求走官方内核内部的 RULES 拨号路径，
// 由内核处理模式、规则和实际策略链；该路径的 tracker 不累计用户业务流量。
func dialProbe(ctx context.Context, proxy C.Proxy, metadata *C.Metadata) (C.Conn, error) {
	// 全局模式的目标域名交给所选节点处理，直连模式走 DIRECT 自身的解析策略。
	// 这两种模式已确定出口，无需为选路额外查询一次普通目标 DNS。
	if proxy == nil {
		switch tunnel.Mode() {
		case tunnel.Direct:
			proxy = allProxies()["DIRECT"]
		case tunnel.Global:
			proxy = allProxies()["GLOBAL"]
		}
	}
	if proxy != nil {
		return proxy.DialContext(ctx, metadata)
	}
	dialer := tunnel.NewDNSDialer(resolver.NodexDNS().DefaultResolver, nil, tunnel.DnsRespectRules)
	conn, err := dialer.DialContext(ctx, "tcp", metadata.RemoteAddress())
	if err != nil {
		return nil, err
	}
	routed, ok := conn.(C.Conn)
	if !ok {
		_ = conn.Close()
		return nil, fmt.Errorf("内核未返回探测连接的实际路由")
	}
	return routed, nil
}
