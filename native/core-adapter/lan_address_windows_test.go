//go:build windows

package coreadapter

import (
	"net"
	"net/netip"
	"testing"

	"golang.org/x/sys/windows"
)

func TestAssignedLANAddressesExcludeLocalOnlyAndGroupAddresses(t *testing.T) {
	var addresses []net.Addr
	for _, value := range []string{"127.0.0.1/8", "169.254.1.2/16", "224.0.0.1/24", "fe80::1/64", "fd00::15/64", "192.168.1.15/24", "10.0.0.15/24"} {
		ip, network, err := net.ParseCIDR(value)
		if err != nil {
			t.Fatal(err)
		}
		network.IP = ip
		addresses = append(addresses, network)
	}
	ipv4, ipv6 := assignedLANAddresses(addresses)
	if ipv4 != netip.MustParseAddr("192.168.1.15") || ipv6 != netip.MustParseAddr("fd00::15") {
		t.Fatalf("局域网地址选择错误：%v、%v", ipv4, ipv6)
	}
	if v4, v6 := assignedLANAddresses(addresses[:4]); v4.IsValid() || v6.IsValid() {
		t.Fatal("仅有不可用地址时不应提供内网 IP")
	}
}

func TestWindowsSnapshotLANAddressBelongsToPhysicalDefaultRoute(t *testing.T) {
	// 只读取系统已分配的地址，不访问外部网络，也不把机器实际地址打印到日志中。
	uplink := windowsDefaultUplink(windows.AF_INET, "")
	if uplink.name == "" {
		t.Skip("当前机器没有 IPv4 实体默认路由")
	}
	iface, err := net.InterfaceByName(uplink.name)
	if err != nil {
		t.Fatal("无法读取默认联网网卡")
	}
	addresses, err := iface.Addrs()
	if err != nil {
		t.Fatal("无法读取默认联网网卡的分配地址")
	}
	ipv4, _ := assignedLANAddresses(addresses)
	if !ipv4.IsValid() {
		t.Skip("默认联网网卡尚未分配 IPv4 地址")
	}
	engine := NewEngine()
	if snapshot := engine.snapshotLocked(); snapshot.LocalIP != ipv4.String() {
		t.Fatal("首页快照未返回默认联网网卡的实际 IPv4 地址")
	}
}
