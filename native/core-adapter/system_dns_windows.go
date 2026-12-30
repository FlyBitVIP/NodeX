package coreadapter

import mdns "github.com/metacubex/mihomo/dns"

// 复用内核 GetAdaptersAddresses 的活动网卡、默认网关和 IPv6 scope 筛选。
func nativeSystemDNS() ([]string, string) {
	addresses, err := mdns.NodexWindowsDNSServers()
	if err != nil {
		return nil, "Windows 读取活动网卡 DNS 失败：" + err.Error()
	}
	return addresses, ""
}
