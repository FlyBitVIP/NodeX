//go:build darwin && !ios

package main

import (
	"net/netip"
	"testing"

	"go4.org/netipx"

	"nodex/core-adapter/internal/mactun"
)

func TestMacTunDoesNotReinstallConnectedIPv6Route(t *testing.T) {
	// 模拟应用保留隧道 DNS 地址、排除其余本地地址后发给助手的实际配置。
	own := netip.MustParsePrefix(mactun.IPv6).Masked()
	var excluded netipx.IPSetBuilder
	excluded.AddPrefix(netip.MustParsePrefix("fc00::/7"))
	excluded.RemovePrefix(own)
	set, err := excluded.IPSet()
	if err != nil {
		t.Fatal(err)
	}
	options := deviceOptions(mactun.Request{Exclude: set.Prefixes()})
	if len(options.Inet6Address) != 1 || options.Inet6Address[0].Masked() != own {
		t.Fatalf("隧道地址异常 %v", options.Inet6Address)
	}
	routes, err := options.BuildAutoRouteRanges(false)
	if err != nil {
		t.Fatal(err)
	}
	public := netip.MustParseAddr("2606:4700:4700::1111")
	hasPublic := false
	for _, route := range routes {
		if route.Overlaps(own) {
			t.Fatalf("静态路由 %s 与系统直连路由 %s 重叠", route, own)
		}
		hasPublic = hasPublic || route.Contains(public)
	}
	if !hasPublic {
		t.Fatal("公网 IPv6 路由缺失")
	}
}
