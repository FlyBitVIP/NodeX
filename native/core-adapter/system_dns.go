package coreadapter

import (
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strings"

	"github.com/metacubex/mihomo/component/resolver"
	"go.yaml.in/yaml/v3"
)

// SetSystemDNS 仅接收宿主在非 VPN 物理网络上读取的 DNS；不自选公共 DNS。
// 停机测速不能改动正在运行的网络配置，运行期只有 VPN 服务可以调用刷新入口。
func SetSystemDNS(payload string) string {
	if err := defaultEngine.setSystemDNS(payload); err != nil {
		return encodeReply(nil, err)
	}
	defaultEngine.mu.Lock()
	configured := len(defaultEngine.systemDNS) > 0
	defaultEngine.mu.Unlock()
	return encodeReply(map[string]bool{"configured": configured}, nil)
}

func (e *Engine) setSystemDNS(payload string) error {
	return e.updateSystemDNS(payload, false)
}

func (e *Engine) updateSystemDNS(payload string, live bool) error {
	var addresses []string
	// 地址数组可单独传入。网络回调还携带物理网络标识，可区分不同 Wi-Fi
	// 上相同的 DNS 地址，也能明确通知旧网络已经断开。
	var event struct {
		Link      string   `json:"link"`
		Addresses []string `json:"addresses"`
	}
	if strings.HasPrefix(strings.TrimSpace(payload), "{") {
		if err := decodePayload(payload, &event); err != nil {
			return err
		}
		addresses = event.Addresses
	} else if err := decodePayload(payload, &addresses); err != nil {
		return err
	}
	if len(addresses) > 16 {
		return failure("INVALID_SYSTEM_DNS", "物理 DNS 地址不能超过 16 个", false)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	values := normalizePhysicalDNS(addresses, effectiveDNSListen(e.settings))
	if len(addresses) > 0 && len(values) == 0 {
		return failure("INVALID_SYSTEM_DNS", "物理网络没有可用的 DNS 地址", false)
	}
	if e.dataDir == "" {
		return failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	if live {
		if e.state != "running" || e.current == nil {
			return failure("NOT_RUNNING", "当前没有运行中的 VPN 会话", false)
		}
		if len(values) == 0 && event.Link == "" {
			return failure("SYSTEM_DNS_UNAVAILABLE", "物理网络 DNS 尚未就绪", true)
		}
	} else if e.current != nil || e.state == "running" || e.state == "starting" {
		return failure("RECONNECT_REQUIRED", "运行中保留已应用 DNS，请在下次明确连接时更新物理 DNS", false)
	}
	changed := event.Link != "" && event.Link != e.networkDNS.link
	if changed {
		e.networkDNS.link = event.Link
	}
	if changed || !slices.Equal(e.systemDNS, values) {
		e.replaceSystemDNSLocked(values, "", live)
	}
	return nil
}

// 仅过滤操作系统提供的候选。订阅显式指定的回环 DNS、非标准端口等保持原样。
func normalizePhysicalDNS(addresses []string, listen string) []string {
	values := []string{}
	seen := map[string]bool{}
	local, _ := netip.ParseAddrPort(listen)
	for _, value := range addresses {
		addr, err := netip.ParseAddr(strings.TrimSpace(value))
		if err != nil {
			continue
		}
		addr = addr.Unmap()
		if addr.IsUnspecified() || addr.IsMulticast() || (addr.IsLinkLocalUnicast() && addr.Is6() && addr.Zone() == "") {
			continue
		}
		switch addr.WithZone("").String() {
		case "198.18.0.1", "198.18.0.2", "fdfe:dcba:9876::1", "fdfe:dcba:9876::2":
			continue
		}
		if resolver.IsSystemDnsBlacklisted(addr.String(), addr.WithZone("").String()) || ownDNSListener(local, addr) {
			continue
		}
		normalized := net.JoinHostPort(addr.String(), "53")
		if addr.Is6() {
			// DNS URL 中要把接口前缀 % 转义，Mihomo 解析 URL 后仍用原始 scope 拨号。
			// IPv6 物理 DNS 直接使用 UDP，禁用 IPv6 地址解析不影响与 IPv6 上游的通信。
			normalized = (&url.URL{Scheme: "udp", Host: normalized, Fragment: "DIRECT"}).String()
			if _, err := url.Parse(normalized); err != nil {
				continue
			}
		}
		if !seen[normalized] {
			values = append(values, normalized)
			seen[normalized] = true
			if len(values) == 16 {
				break
			}
		}
	}
	return values
}

func ownDNSListener(listener netip.AddrPort, addr netip.Addr) bool {
	if listener.Port() != 53 {
		return false
	}
	if !listener.Addr().IsUnspecified() {
		return listener.Addr().Unmap() == addr
	}
	if addr.IsLoopback() {
		return true
	}
	locals, _ := net.InterfaceAddrs()
	for _, local := range locals {
		if ip, ok := local.(*net.IPNet); ok {
			if candidate, ok := netip.AddrFromSlice(ip.IP); ok && candidate.Unmap() == addr.WithZone("") {
				return true
			}
		}
	}
	return false
}

// 离线导入/校验可以保留 system 占位；只有真正启动前才要求宿主提供物理 DNS。
func requireSystemDNS(data []byte) error {
	var raw map[string]any
	if err := yaml.Unmarshal(data, &raw); err != nil {
		return err
	}
	dns, _ := raw["dns"].(map[string]any)
	// 只在主组完全依赖 system 且没有备用时拦截。局部策略、引导和直连
	// 是否可用由实际查询决定，不能因为一条未命中的策略阻断整个 VPN。
	if enabled, ok := dns["enable"].(bool); ok && !enabled {
		return nil
	}
	main, _ := dns["nameserver"].([]any)
	fallback, _ := dns["fallback"].([]any)
	if len(main) == 0 || slices.ContainsFunc(append(slices.Clone(main), fallback...), func(v any) bool { return !systemDNSServer(v) }) {
		return nil
	}
	return failure("SYSTEM_DNS_UNAVAILABLE", "尚未读取物理网络 DNS，请重新连接或设置 DNS 地址", true)
}

func overlaySystemDNS(dns map[string]any, addresses []string) error {
	for _, key := range []string{"nameserver", "default-nameserver", "fallback", "proxy-server-nameserver", "direct-nameserver"} {
		list, ok := dns[key].([]any)
		if !ok {
			if typed, ok := dns[key].([]string); ok {
				for _, v := range typed {
					list = append(list, v)
				}
			}
		}
		if len(list) == 0 {
			continue
		}
		result := []any{}
		for _, item := range list {
			if systemDNSServer(item) {
				if len(addresses) == 0 {
					result = append(result, item)
				}
				for _, address := range addresses {
					result = append(result, address)
				}
			} else {
				result = append(result, item)
			}
		}
		dns[key] = result
	}
	for _, key := range []string{"nameserver-policy", "proxy-server-nameserver-policy"} {
		policies, _ := dns[key].(map[string]any)
		for domain, value := range policies {
			var list []any
			switch value := value.(type) {
			case string:
				list = []any{value}
			case []any:
				list = value
			case []string:
				for _, v := range value {
					list = append(list, v)
				}
			default:
				continue
			}
			holder := map[string]any{"nameserver": list}
			if err := overlaySystemDNS(holder, addresses); err != nil {
				return err
			}
			policies[domain] = holder["nameserver"]
		}
	}
	return nil
}

func systemDNSServer(value any) bool {
	text, ok := value.(string)
	return ok && (text == "system" || text == "system://" || text == "dhcp://system")
}
