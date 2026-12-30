//go:build !android

package coreadapter

import (
	"net/netip"
	"strings"

	C "github.com/metacubex/mihomo/constant"
)

const trafficKind = "domain"

// 优先使用内核确认的嗅探域名，其次用原始目标域名。纯 IP 流量不通过
// 反向 DNS 猜测，更不能把 fake-IP、代理入口地址或访问路径计入域名排行。
func trafficIdentity(metadata *C.Metadata) (string, string) {
	if metadata == nil {
		return "", ""
	}
	for _, raw := range []string{metadata.SniffHost, metadata.Host} {
		host := strings.TrimSuffix(strings.TrimSpace(raw), ".")
		if host == "" || !validTrafficName(host) || strings.ContainsAny(host, "[]%") {
			continue
		}
		if _, err := netip.ParseAddr(host); err == nil {
			continue
		}
		return strings.ToLower(host), ""
	}
	return "", ""
}
