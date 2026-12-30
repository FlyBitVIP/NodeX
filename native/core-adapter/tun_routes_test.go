package coreadapter

import (
	"encoding/json"
	"net"
	"net/netip"
	"testing"

	"go4.org/netipx"
)

// 检查手机拿到的实际桥接数据，也验证交给 NetworkExtension 的点分掩码。
func readSystemTunRoutes(t *testing.T, e *Engine, included bool) *netipx.IPSet {
	t.Helper()
	reply := featureCall(t, e, "core.tunRoutes", map[string]bool{"included": included})
	if !reply.OK {
		t.Fatalf("读取路由失败：%+v", reply.Error)
	}
	data, err := json.Marshal(reply.Data)
	if err != nil {
		t.Fatal(err)
	}
	var plan struct {
		Routes []struct {
			Address      netip.Addr
			PrefixLength int
			SubnetMask   string
		}
	}
	if err := json.Unmarshal(data, &plan); err != nil {
		t.Fatal(err)
	}
	var builder netipx.IPSetBuilder
	for _, route := range plan.Routes {
		prefix := netip.PrefixFrom(route.Address, route.PrefixLength)
		if !prefix.IsValid() || prefix != prefix.Masked() {
			t.Fatalf("非法系统路由：%+v", route)
		}
		if route.Address.Is4() && net.IP(net.CIDRMask(prefix.Bits(), 32)).String() != route.SubnetMask ||
			route.Address.Is6() && route.SubnetMask != "" {
			t.Fatalf("错误的系统掩码：%+v", route)
		}
		builder.AddPrefix(prefix)
	}
	set, err := builder.IPSet()
	if err != nil {
		t.Fatal(err)
	}
	return set
}

func TestSystemTunIPv4Only(t *testing.T) {
	e := featureEngine(t, "ipv6: false\ndns: {ipv6: true}\nrules: ['MATCH,DIRECT']\n")
	routed := readSystemTunRoutes(t, e, true)
	if !routed.Contains(netip.MustParseAddr("198.18.0.2")) || !routed.Contains(netip.MustParseAddr("1.1.1.1")) ||
		routed.Contains(netip.MustParseAddr("192.168.0.1")) || routed.OverlapsPrefix(netip.MustParsePrefix("::/0")) {
		t.Fatal("Android 纯 IPv4 模式下包含路由不正确")
	}
	// Apple 仍使用双栈默认路由接收数据，不能将 IPv6 公网地址列入物理网络直通范围。
	excluded := readSystemTunRoutes(t, e, false)
	if excluded.Contains(netip.MustParseAddr("240e::1")) || !excluded.Contains(netip.MustParseAddr("fd00::1")) {
		t.Fatal("Apple 隧道排除路由异常")
	}
}

func TestSystemTunLANRoutes(t *testing.T) {
	// 即使订阅声明整网段 TUN 路由，系统网卡仍应用客户端的本地绕过策略。
	e := featureEngine(t, "tun: {enable: true, route-address: ['0.0.0.0/0']}\nrules: ['MATCH,REJECT']\n")
	pass := readSystemTunRoutes(t, e, false)
	routed := readSystemTunRoutes(t, e, true)
	var desktop, inverse netipx.IPSetBuilder
	for _, prefix := range e.current.General.Tun.RouteExcludeAddress {
		desktop.AddPrefix(prefix)
	}
	excluded, err := desktop.IPSet()
	if err != nil || !pass.Equal(excluded) {
		t.Fatalf("桌面与苹果的排除路由不一致：%v", err)
	}
	inverse.AddSet(pass)
	inverse.Complement()
	wantRouted, err := inverse.IPSet()
	if err != nil || !routed.Equal(wantRouted) {
		t.Fatalf("安卓分流路由没有完整覆盖排除网段以外的空间：%v", err)
	}
	for _, ip := range []string{"10.10.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1",
		"192.168.255.255", "127.0.0.1", "127.10.1.2", "169.254.100.1", "224.0.0.251", "239.255.255.250",
		"255.255.255.255", "::1", "fd00::1", "fdfe:dcba:9876::4", "fe80::1", "ff02::fb"} {
		if !pass.Contains(netip.MustParseAddr(ip)) {
			t.Errorf("局域网地址 %s 被送入 TUN", ip)
		}
	}
	for _, ip := range []string{"1.1.1.1", "172.15.255.255", "172.32.0.1", "192.169.0.1", "100.64.0.1",
		"198.18.0.2", "198.18.99.1", "fdfe:dcba:9876::2", "2606:4700:4700::1111", "64:ff9b::808:808"} {
		if !routed.Contains(netip.MustParseAddr(ip)) {
			t.Errorf("公网、隧道 DNS 或合成地址 %s 被排除了", ip)
		}
	}
}

func TestSystemTunPrivateFakeIPRoutes(t *testing.T) {
	dns := map[string]any{"enable": true, "enhanced-mode": "fake-ip", "ipv6": true,
		"fake-ip-range": "10.203.0.1/24", "fake-ip-range6": "fd90:abcd::1/112"}
	for _, tc := range []struct {
		mode string
		v6   bool
	}{{"fake-ip", true}, {"fake-ip", false}, {"redir-host", true}} {
		dns["enhanced-mode"] = tc.mode
		prefixes, err := tunRouteExclusions(dns, tc.v6)
		if err != nil {
			t.Fatal(err)
		}
		for ip, bypass := range map[string]bool{"10.203.0.61": tc.mode != "fake-ip", "fd90:abcd::2": tc.mode != "fake-ip" || !tc.v6,
			"10.203.1.1": true, "fd90:abcd::1:0": true, "127.0.0.1": true, "fdfe:dcba:9876::2": false} {
			addr := netip.MustParseAddr(ip)
			found := false
			for _, prefix := range prefixes {
				found = found || prefix.Contains(addr)
			}
			if found != bypass {
				t.Errorf("%+v 下 %s 的绕过状态为 %v，期望 %v", tc, ip, found, bypass)
			}
		}
	}
}
