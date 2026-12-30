package coreadapter

import (
	"encoding/json"
	"net"
	"net/netip"
	"runtime"
	"strconv"
	"strings"

	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	LC "github.com/metacubex/mihomo/listener/config"
)

func cleanTunSettings(input map[string]any) (map[string]any, error) {
	data, err := json.Marshal(input)
	if err != nil || len(data) > 16<<10 {
		return nil, failure("INVALID_SETTINGS", "TUN 设置必须为不超过16KiB的对象", false)
	}
	var source map[string]any
	_ = json.Unmarshal(data, &source)
	result := map[string]any{}
	for key, value := range source {
		if key != "stack" && key != "mtu" && key != "autoRoute" && key != "autoDetectInterface" && key != "strictRoute" && key != "dnsHijack" {
			return nil, failure("INVALID_SETTINGS", "不支持的 TUN 设置："+key+"；enable/device/fd/地址由平台管理", false)
		}
		if emptyOverride(value) {
			continue
		}
		valid := false
		switch key {
		case "stack":
			valid = overrideEnum(value, "system", "gvisor", "mixed")
		case "mtu":
			valid = overrideInteger(value, float64(appLimits.MinTunMTU), float64(appLimits.MaxTunMTU))
		case "autoRoute", "autoDetectInterface", "strictRoute":
			_, valid = value.(bool)
		case "dnsHijack":
			valid = overrideStrings(value, validTunDNSHijack)
			if list, ok := value.([]any); !ok || len(list) > appLimits.MaxDNSHijackEntries {
				valid = false
			}
		}
		if !valid {
			return nil, failure("INVALID_SETTINGS", "TUN 设置格式或取值无效："+key, false)
		}
		result[key] = value
	}
	if len(result) == 0 {
		return nil, nil
	}
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		return nil, failure("UNSUPPORTED_TUN_SETTINGS", "此平台的 TUN 由系统 VPN/PacketFlow 管理，暂不支持这些自定义参数", false)
	}
	return result, nil
}

func validTunDNSHijack(value string) bool {
	if scheme, rest, found := strings.Cut(value, "://"); found {
		if scheme != "tcp" && scheme != "udp" {
			return false
		}
		value = rest
	}
	host, port, err := net.SplitHostPort(value)
	if err != nil {
		return false
	}
	if host != "any" {
		if _, err := netip.ParseAddr(host); err != nil {
			return false
		}
	}
	number, err := strconv.Atoi(port)
	return err == nil && number >= 1 && number <= 65535
}

// 只组装宿主管理的基础参数。IPv6 地址需要等订阅、用户覆写和系统能力检查全部完成。
func desktopTunOptions(settings map[string]any) LC.Tun {
	options := LC.Tun{Enable: true, Device: "nodex", Stack: C.TunGvisor, MTU: appDefaults.DesktopTunMTU,
		AutoRoute: true, AutoDetectInterface: true, DNSHijack: []string{appDefaults.DesktopTunDNSHijack},
		Inet4Address: []netip.Prefix{netip.MustParsePrefix("198.18.0.1/30")}}
	if runtime.GOOS == "linux" {
		// 保留桌面会话的 DNS 配置。经 TUN 路由的 DNS 仍由 dns-hijack 处理。
		options.DNSMode = "disabled"
	}
	if value, ok := settings["stack"].(string); ok {
		options.Stack = map[string]C.TUNStack{"system": C.TunSystem, "gvisor": C.TunGvisor, "mixed": C.TunMixed}[value]
	}
	if value, ok := settings["mtu"].(float64); ok {
		options.MTU = uint32(value)
	}
	if value, ok := settings["autoRoute"].(bool); ok {
		options.AutoRoute = value
	}
	if value, ok := settings["autoDetectInterface"].(bool); ok {
		options.AutoDetectInterface = value
	}
	if value, ok := settings["strictRoute"].(bool); ok {
		options.StrictRoute = value
	}
	if list, ok := settings["dnsHijack"].([]any); ok && len(list) > 0 {
		options.DNSHijack = nil
		for _, value := range list {
			options.DNSHijack = append(options.DNSHijack, value.(string))
		}
	}
	return options
}

// 网卡地址族取决于系统接管方式。dns.ipv6 仅控制 AAAA 应答，不代表禁用 IPv6。
// 热切换也要使用同一判断，防止内核已换配置但系统仍保留旧网卡和路由。
func tunCapturesIPv6(platform string, general *config.General) bool {
	switch platform {
	case "windows":
		// WFP 仍保护两个地址族，遵守 Mihomo 对本机接口能力的检查。
		return general.IPv6 && len(general.Tun.Inet6Address) > 0
	case "android":
		// Android 的系统 VPN 默认阻止未配置的地址族。应用不一定有权枚举物理网卡。
		return general.IPv6
	default:
		// Linux 和 Apple 的默认路由只接管已配置的地址族。保留 IPv6 收包路径，
		// 让缓存的 IPv6 目标仍经过分流及 DIRECT 检查，避免走物理网卡绕过隧道。
		return true
	}
}

func runtimeDesktopTunOptions(settings map[string]any, general *config.General) LC.Tun {
	options := desktopTunOptions(settings)
	if tunCapturesIPv6(runtime.GOOS, general) {
		options.Inet6Address = []netip.Prefix{netip.MustParsePrefix(tunIPv6Address)}
	}
	// 排除表还用于 Windows 防护的局域网例外，必须保留双栈。sing-tun 只为
	// 有对应地址的族安装路由和 DNS，纯 IPv4 时不会创建 IPv6 路由。
	options.RouteExcludeAddress = general.Tun.RouteExcludeAddress
	return options
}

func tunSettingsYAML(settings map[string]any) map[string]any {
	options := desktopTunOptions(settings)
	// Mihomo 的枚举展示名带大小写，最终 YAML 使用 Schema 规定的小写值。
	return map[string]any{"enable": false, "stack": strings.ToLower(options.Stack.String()), "mtu": options.MTU,
		"auto-route": options.AutoRoute, "auto-detect-interface": options.AutoDetectInterface,
		"strict-route": options.StrictRoute, "dns-hijack": options.DNSHijack}
}
