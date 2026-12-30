package coreadapter

import (
	"net"
	"net/netip"
	"slices"
	"strings"

	"go4.org/netipx"
)

// 系统 TUN 对目的地址分流。局域网、回环、链路本地及局域网发现流量交回物理网络。
// IPv6 的 ::/127 同时涵盖未指定地址和回环地址，避免向系统安装指向 ::/128 的路由。
var localTunPrefixes = []netip.Prefix{
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("224.0.0.0/24"),
	netip.MustParsePrefix("239.0.0.0/8"),
	netip.MustParsePrefix("255.255.255.255/32"),
	netip.MustParsePrefix("::/127"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff01::/16"),
	netip.MustParsePrefix("ff02::/16"),
}

var privateTunPrefixes = []netip.Prefix{
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("fc00::/7"),
}

const tunIPv6Address = "fdfe:dcba:9876::1/126"

func tunRouteExclusions(dns map[string]any, ipv6Enabled bool) ([]netip.Prefix, error) {
	var local netipx.IPSetBuilder
	for _, prefix := range localTunPrefixes {
		local.AddPrefix(prefix)
	}
	for _, prefix := range privateTunPrefixes {
		local.AddPrefix(prefix)
	}
	// 网卡自身的小网段位于 ULA 内，虚拟网关和 DNS 必须仍能送到内核。
	local.RemovePrefix(netip.MustParsePrefix(tunIPv6Address).Masked())
	mode, _ := dns["enhanced-mode"].(string)
	if dns["enable"] == true && strings.EqualFold(mode, "fake-ip") {
		keepPrivateFakeIPInTun(&local, dns["fake-ip-range"])
		if ipv6Enabled && dns["ipv6"] == true {
			keepPrivateFakeIPInTun(&local, dns["fake-ip-range6"])
		}
	}
	set, err := local.IPSet()
	if err != nil {
		return nil, err
	}
	// Mihomo 应用配置时会按 ComparePrefix 原地排序。候选也使用相同顺序，
	// 否则仅换 DNS 上游的订阅也会被误认为改变了网卡路由。
	prefixes := set.Prefixes()
	slices.SortFunc(prefixes, netipx.ComparePrefix)
	return prefixes, nil
}

// 显式分配给 Fake-IP 的私网子段由内核还原域名，其相邻局域网地址仍直连。
// 回环和链路本地地址始终留给系统。无效的 DNS 配置交给 Mihomo 正常报错。
func keepPrivateFakeIPInTun(local *netipx.IPSetBuilder, value any) {
	text, _ := value.(string)
	prefix, err := netip.ParsePrefix(text)
	if err != nil {
		return
	}
	for _, private := range privateTunPrefixes {
		if prefix.Bits() >= private.Bits() && private.Contains(prefix.Addr()) {
			local.RemovePrefix(prefix.Masked())
			return
		}
	}
}

// Android 各支持版本都可安装包含路由，Apple 则在默认路由上设置排除路由。
// 两种表示和桌面 Mihomo 共用当前配置中的同一组网段。
func (e *Engine) systemTunRoutesLocked(payload string) (any, error) {
	var request struct {
		Included bool `json:"included"`
	}
	if err := decodePayload(payload, &request); err != nil {
		return nil, err
	}
	if e.current == nil {
		return nil, failure("NOT_RUNNING", "内核尚未启动，无法取得系统 TUN 路由", false)
	}
	prefixes := e.current.General.Tun.RouteExcludeAddress
	if request.Included {
		var local netipx.IPSetBuilder
		for _, prefix := range prefixes {
			local.AddPrefix(prefix)
		}
		// Android 的包含路由决定 VpnService 可以通过的地址族。取补集前排除
		// 整个 IPv6 空间，避免单独一条 IPv6 路由又让系统放行该地址族。
		if !tunCapturesIPv6("android", e.current.General) {
			local.AddPrefix(netip.MustParsePrefix("::/0"))
		}
		local.Complement()
		routed, err := local.IPSet()
		if err != nil {
			return nil, err
		}
		prefixes = routed.Prefixes()
	}
	type route struct {
		Address      string `json:"address"`
		PrefixLength int    `json:"prefixLength"`
		SubnetMask   string `json:"subnetMask,omitempty"`
	}
	routes := make([]route, 0, len(prefixes))
	for _, prefix := range prefixes {
		item := route{Address: prefix.Addr().String(), PrefixLength: prefix.Bits()}
		if prefix.Addr().Is4() {
			item.SubnetMask = net.IP(net.CIDRMask(prefix.Bits(), 32)).String()
		}
		routes = append(routes, item)
	}
	return map[string]any{"routes": routes}, nil
}
