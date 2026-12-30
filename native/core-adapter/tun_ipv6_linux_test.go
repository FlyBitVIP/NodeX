//go:build linux && !android && with_gvisor

package coreadapter

import (
	"net"
	"net/netip"
	"os"
	"testing"
)

// 需要独立网络命名空间、带 IPv4 默认路由的测试网卡和 /dev/net/tun。
// 分别在系统禁用 IPv6 和双栈环境里运行，避免测试进程碰到宿主机的路由。
func TestLinuxTunIsolatedAddressFamilies(t *testing.T) {
	mode := os.Getenv("NODEX_TEST_ISOLATED_TUN")
	if mode != "ipv4" && mode != "dual" {
		t.Skip("仅在隔离网络命名空间运行真实网卡测试")
	}
	self, err := os.Readlink("/proc/self/ns/net")
	initNS, initErr := os.Readlink("/proc/1/ns/net")
	if err != nil || initErr != nil || self == initNS {
		t.Fatal("拒绝在宿主网络上运行")
	}
	if linuxTunIPv6Disabled() != (mode == "ipv4") {
		t.Fatal("系统 IPv6 状态与预设不符")
	}
	e := featureEngine(t, "ipv6: false\ndns: {ipv6: false}\nrules: ['MATCH,DIRECT']\n")
	for range 2 {
		if reply := featureCall(t, e, "core.tun", map[string]bool{"enabled": true}); !reply.OK {
			t.Fatalf("真实网卡启动失败：%+v", reply.Error)
		}
		device, err := net.InterfaceByName("nodex")
		if err != nil {
			t.Fatal(err)
		}
		addrs, err := device.Addrs()
		if err != nil {
			t.Fatal(err)
		}
		var got4, got6 bool
		for _, addr := range addrs {
			prefix := netip.MustParsePrefix(addr.String())
			got4 = got4 || prefix.String() == "198.18.0.1/30"
			got6 = got6 || prefix.String() == tunIPv6Address
		}
		if !got4 || got6 != (mode == "dual") {
			t.Fatalf("网卡实际地址不符合系统能力：%v", addrs)
		}
		if reply := featureCall(t, e, "core.tun", map[string]bool{"enabled": false}); !reply.OK {
			t.Fatalf("关闭失败：%v", reply.Error)
		}
		if _, err := net.InterfaceByName("nodex"); err == nil {
			t.Fatal("关闭后网卡仍在")
		}
	}
}
