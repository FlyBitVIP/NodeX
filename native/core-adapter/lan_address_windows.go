//go:build windows

package coreadapter

import (
	"net"
	"net/netip"
	"time"

	"golang.org/x/sys/windows"
)

func (e *Engine) localLANAddress(now time.Time) string {
	// 首页快照每秒查询，网卡和默认路由只需要定期刷新。
	if !now.Before(e.localIPRefreshAt) {
		e.localIP = windowsLANAddress()
		e.localIPRefreshAt = now.Add(5 * time.Second)
	}
	return e.localIP
}

func windowsLANAddress() string {
	// 优先显示联网网卡实际分配的地址。默认路由检测已排除 TUN 等虚拟接口。
	for _, family := range []uint16{windows.AF_INET, windows.AF_INET6} {
		uplink := windowsDefaultUplink(family, "")
		if uplink.name == "" {
			continue
		}
		iface, err := net.InterfaceByName(uplink.name)
		if err != nil {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		ipv4, ipv6 := assignedLANAddresses(addresses)
		if family == windows.AF_INET && ipv4.IsValid() {
			return ipv4.String()
		}
		if family == windows.AF_INET6 && ipv6.IsValid() {
			return ipv6.String()
		}
	}

	// 没有默认网关的局域网仍可用。仅从已连接的实体网卡回退，避免误报虚拟交换机的地址。
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	var fallbackIPv6 netip.Addr
	for _, iface := range interfaces {
		card := windows.MibIfRow2{InterfaceIndex: uint32(iface.Index)}
		const hardwareInterface = 1
		if windows.GetIfEntry2Ex(windows.MibIfEntryNormalWithoutStatistics, &card) != nil ||
			!physicalEgressCard(&card) || card.InterfaceAndOperStatusFlags&hardwareInterface == 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		ipv4, ipv6 := assignedLANAddresses(addresses)
		if ipv4.IsValid() {
			return ipv4.String()
		}
		if !fallbackIPv6.IsValid() {
			fallbackIPv6 = ipv6
		}
	}
	if fallbackIPv6.IsValid() {
		return fallbackIPv6.String()
	}
	return ""
}

func assignedLANAddresses(addresses []net.Addr) (ipv4, ipv6 netip.Addr) {
	for _, address := range addresses {
		prefix, err := netip.ParsePrefix(address.String())
		if err != nil {
			continue
		}
		ip := prefix.Addr().Unmap()
		// GlobalUnicast 也包括 RFC1918 和 ULA，排除回环、链路本地及组播。
		if !ip.IsGlobalUnicast() {
			continue
		}
		if ip.Is4() && !ipv4.IsValid() {
			ipv4 = ip
		}
		if ip.Is6() && !ipv6.IsValid() {
			ipv6 = ip
		}
	}
	return ipv4, ipv6
}
