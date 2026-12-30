package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/netip"
	"strconv"
	"strings"

	"github.com/metacubex/mihomo/config"
)

// 覆写白名单仅包含当前内核支持的配置字段，
// 平台接管、控制面和业务路由由宿主管理。
func cleanCoreOverrides(input map[string]any) (map[string]any, error) {
	data, err := json.Marshal(input)
	if err != nil || len(data) > 128<<10 {
		return nil, failure("INVALID_SETTINGS", "核心覆写必须为不超过 128KiB 的 JSON 对象", false)
	}
	var source map[string]any
	_ = json.Unmarshal(data, &source)
	result := map[string]any{}
	for key, value := range source {
		if !allowedCoreOverride(key) {
			return nil, failure("INVALID_SETTINGS", "不支持的核心覆写字段："+key, false)
		}
		if emptyOverride(value) {
			continue
		}
		var valid bool
		switch key {
		case "etag-support", "disable-keep-alive", "inbound-tfo", "inbound-mptcp", "geodata-mode", "geo-auto-update":
			_, valid = value.(bool)
		case "keep-alive-idle", "keep-alive-interval":
			valid = overrideInteger(value, 0, 86400)
		case "geo-update-interval":
			valid = overrideInteger(value, 1, 8760)
		case "geodata-loader":
			valid = overrideEnum(value, "standard", "memconservative")
		case "geosite-matcher":
			valid = overrideEnum(value, "succinct", "mph")
		case "authentication":
			valid = overrideStrings(value, func(text string) bool { return strings.Contains(text, ":") && !strings.ContainsAny(text, "\r\n\x00") })
		case "skip-auth-prefixes", "lan-allowed-ips", "lan-disallowed-ips":
			valid = overrideStrings(value, func(text string) bool { _, err := netip.ParsePrefix(text); return err == nil })
		case "hosts":
			valid = validHostsOverride(value)
		case "geox-url":
			var urls config.RawGeoXUrl
			valid = strictOverride(value, &urls) == nil
			if valid {
				for _, address := range []string{urls.GeoIp, urls.Mmdb, urls.ASN, urls.GeoSite} {
					if address != "" && validateTestURL(address) != nil {
						valid = false
					}
				}
			}
		case "experimental":
			var experimental config.RawExperimental
			valid = strictOverride(value, &experimental) == nil
		case "sniffer":
			var sniffer config.RawSniffer
			valid = strictOverride(value, &sniffer) == nil && validSnifferOverride(sniffer)
		case "ntp":
			var ntp config.RawNTP
			valid = strictOverride(value, &ntp) == nil && !ntp.WriteToSystem && ntp.Port >= 0 && ntp.Port <= 65535 && ntp.Interval >= 0 && ntp.Interval <= 10080
			if ntp.Enable && (ntp.Server == "" || strings.ContainsAny(ntp.Server, "/\r\n\x00") || ntp.Port < 1 || ntp.Interval < 1) {
				valid = false
			}
		default:
			return nil, failure("INVALID_SETTINGS", "不支持的核心覆写字段："+key+"（节点、分组、规则、providers 和平台控制面不能覆写）", false)
		}
		if !valid {
			return nil, failure("INVALID_SETTINGS", "核心覆写字段格式或取值无效："+key, false)
		}
		result[key] = value
	}
	if len(result) == 0 {
		return nil, nil
	}
	return result, nil
}

func allowedCoreOverride(key string) bool {
	switch key {
	case "etag-support", "disable-keep-alive", "inbound-tfo", "inbound-mptcp", "geodata-mode", "geo-auto-update", "keep-alive-idle", "keep-alive-interval", "geo-update-interval", "geodata-loader", "geosite-matcher", "authentication", "skip-auth-prefixes", "lan-allowed-ips", "lan-disallowed-ips", "hosts", "geox-url", "experimental", "sniffer", "ntp":
		return true
	}
	return false
}

// 仅迁移已停用的偏好字段，其他未知字段按校验错误处理。
// 订阅业务字段单独归一化，全局 UA 不写回订阅。
func stripRetiredOverrides(source map[string]any) map[string]any {
	if source == nil {
		return nil
	}
	result := make(map[string]any, len(source))
	for key, value := range source {
		if key == "global-client-fingerprint" || key == "global-ua" || key == "external-controller" || key == "secret" || key == "external-controller-cors" {
			continue
		}
		result[key] = value
	}
	return result
}

// 空值表示继承，false 和数值 0 都是有效的显式选择。
func emptyOverride(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(v) == ""
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return false
}

func overrideInteger(value any, min, max float64) bool {
	number, ok := value.(float64)
	return ok && number >= min && number <= max && number == float64(int64(number))
}

func overrideEnum(value any, allowed ...string) bool {
	text, ok := value.(string)
	if !ok {
		return false
	}
	for _, item := range allowed {
		if item == text {
			return true
		}
	}
	return false
}

func overrideStrings(value any, check func(string) bool) bool {
	items, ok := value.([]any)
	if !ok || len(items) > 4096 {
		return false
	}
	for _, item := range items {
		text, ok := item.(string)
		if !ok || text == "" || len(text) > 4096 || !check(text) {
			return false
		}
	}
	return true
}

func strictOverride(value any, target any) error {
	if _, ok := value.(map[string]any); !ok {
		return fmt.Errorf("必须为对象")
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}

func validHostsOverride(value any) bool {
	entries, ok := value.(map[string]any)
	if !ok || len(entries) > 4096 {
		return false
	}
	valid := func(text string) bool {
		return text != "" && len(text) <= 253 && !strings.ContainsAny(text, " \r\n\x00/:") || func() bool { _, err := netip.ParseAddr(text); return err == nil }()
	}
	for name, addresses := range entries {
		if name == "" || len(name) > 253 || strings.ContainsAny(name, " \r\n\x00/:") {
			return false
		}
		if text, ok := addresses.(string); ok {
			if !valid(text) {
				return false
			}
		} else if !overrideStrings(addresses, valid) {
			return false
		}
	}
	return true
}

func validSnifferOverride(value config.RawSniffer) bool {
	if !validSnifferPorts(value.Ports) {
		return false
	}
	for _, prefix := range append(append([]string{}, value.SkipSrcAddress...), value.SkipDstAddress...) {
		if _, err := netip.ParsePrefix(prefix); err != nil {
			return false
		}
	}
	for protocol := range value.Sniff {
		if protocol != "HTTP" && protocol != "TLS" && protocol != "QUIC" {
			return false
		}
		if !validSnifferPorts(value.Sniff[protocol].Ports) {
			return false
		}
	}
	for _, protocol := range value.Sniffing {
		if protocol != "http" && protocol != "tls" && protocol != "quic" {
			return false
		}
	}
	return true
}

func validSnifferPorts(ports []string) bool {
	for _, text := range ports {
		parts := strings.Split(strings.Trim(text, "[ ]"), "-")
		if len(parts) > 2 {
			return false
		}
		var first uint64
		for index, part := range parts {
			number, err := strconv.ParseUint(strings.TrimSpace(part), 10, 16)
			if err != nil || number == 0 {
				return false
			}
			if index == 0 {
				first = number
			} else if number < first {
				return false
			}
		}
	}
	return true
}
