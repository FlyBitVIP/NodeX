package coreadapter

import "net/netip"

// 198.18.0.0/15 是 IANA 测试保留网段，也是常见的外部 FakeIP 池。
// 原始应答不受内核 fake-ip-range 影响。自定义地址池可能覆盖合法内网入口，
// 地址落在池内不代表它已被分配为映射地址。
var dnsBenchmarkRange = netip.MustParsePrefix("198.18.0.0/15")

const dnsBenchmarkWarning = "应答包含 198.18.0.0/15 测试保留网段地址，可能来自其他代理的 FakeIP 映射，不能据此确认真实公网入口。"

func dnsAddressWarning(answers []string) string {
	for _, answer := range answers {
		ip, err := netip.ParseAddr(answer)
		if err == nil && dnsBenchmarkRange.Contains(ip.Unmap()) {
			return dnsBenchmarkWarning
		}
	}
	return ""
}
