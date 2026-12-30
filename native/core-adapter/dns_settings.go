package coreadapter

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/netip"
	"net/url"
	"strings"

	mdns "github.com/metacubex/mihomo/dns"
)

var dnsBooleanKeys = map[string]bool{"prefer-h3": true, "ipv6": true, "use-hosts": true, "use-system-hosts": true, "respect-rules": true, "fallback-lazy-query": true, "direct-nameserver-follow-policy": true}
var dnsIntegerKeys = map[string]bool{"ipv6-timeout": true, "cache-max-size": true, "fake-ip-ttl": true}
var dnsServerKeys = map[string]bool{"nameserver": true, "default-nameserver": true, "fallback": true, "proxy-server-nameserver": true, "direct-nameserver": true}

// 空字段表示继承；false/0 不能当空值吞掉。未知字段即使为空也必须拒绝。
func cleanDNSOverrides(input map[string]any) (map[string]any, error) {
	if len(input) == 0 {
		return nil, nil
	}
	data, err := json.Marshal(input)
	if err != nil || len(data) > 65536 {
		return nil, failure("INVALID_SETTINGS", "DNS 覆盖无效或超过 64KiB", false)
	}
	result := map[string]any{}
	for key, value := range input {
		allowed := dnsBooleanKeys[key] || dnsIntegerKeys[key] || dnsServerKeys[key]
		switch key {
		case "listen", "enhanced-mode", "fake-ip-filter-mode", "cache-algorithm", "fake-ip-range", "fake-ip-range6", "fake-ip-filter", "nameserver-policy", "proxy-server-nameserver-policy", "fallback-filter":
			allowed = true
		}
		if !allowed {
			return nil, failure("INVALID_SETTINGS", "当前核心不支持或平台持有 DNS 字段："+key, false)
		}
		if emptyDNSValue(value) {
			continue
		}
		if dnsBooleanKeys[key] {
			if _, ok := value.(bool); !ok {
				return nil, dnsSettingError(key, "必须为布尔值")
			}
		}
		if dnsIntegerKeys[key] {
			if !dnsInteger(value) {
				return nil, dnsSettingError(key, "必须为 0～2147483647 的整数")
			}
		}
		if dnsServerKeys[key] {
			list, err := dnsStringList(value, key)
			if err != nil {
				return nil, err
			}
			if err := validateDNSServers(list, key == "default-nameserver"); err != nil {
				return nil, dnsSettingError(key, err.Error())
			}
		}
		switch key {
		case "listen":
			if err := validateDNSListen(value); err != nil {
				return nil, err
			}
		case "enhanced-mode":
			if !oneOf(value, "normal", "fake-ip", "redir-host") {
				return nil, dnsSettingError(key, "仅支持 normal、fake-ip、redir-host")
			}
		case "fake-ip-filter-mode":
			if !oneOf(value, "blacklist", "whitelist", "rule") {
				return nil, dnsSettingError(key, "仅支持 blacklist、whitelist、rule")
			}
		case "cache-algorithm":
			if !oneOf(value, "lru", "arc") {
				return nil, dnsSettingError(key, "仅支持 lru、arc")
			}
		case "fake-ip-range", "fake-ip-range6":
			text, ok := value.(string)
			prefix, err := netip.ParsePrefix(text)
			if !ok || err != nil || (key == "fake-ip-range" && !prefix.Addr().Is4()) || (key == "fake-ip-range6" && !prefix.Addr().Is6()) {
				return nil, dnsSettingError(key, "必须为对应 IPv4/IPv6 CIDR")
			}
		case "fake-ip-filter":
			if _, err := dnsStringList(value, key); err != nil {
				return nil, err
			}
		case "nameserver-policy", "proxy-server-nameserver-policy":
			mapping, ok := value.(map[string]any)
			if !ok {
				return nil, dnsSettingError(key, "必须为域名策略映射")
			}
			cleaned := map[string]any{}
			for domain, servers := range mapping {
				if len(domain) == 0 || len(domain) > 2048 || strings.ContainsAny(domain, "\r\n\x00") {
					return nil, dnsSettingError(key, "策略名称无效")
				}
				if emptyDNSValue(servers) {
					continue
				}
				var list []string
				if text, ok := servers.(string); ok {
					list = []string{text}
				} else {
					var err error
					list, err = dnsStringList(servers, key)
					if err != nil {
						return nil, err
					}
				}
				if err := validateDNSServers(list, false); err != nil {
					return nil, dnsSettingError(key, err.Error())
				}
				cleaned[domain] = servers
			}
			value = cleaned
		case "fallback-filter":
			mapping, ok := value.(map[string]any)
			if !ok {
				return nil, dnsSettingError(key, "必须为对象")
			}
			cleaned := map[string]any{}
			for name, item := range mapping {
				if name != "geoip" && name != "geoip-code" && name != "ipcidr" && name != "domain" && name != "geosite" {
					return nil, dnsSettingError(key, "不支持字段 "+name)
				}
				if emptyDNSValue(item) {
					continue
				}
				switch name {
				case "geoip":
					if _, ok := item.(bool); !ok {
						return nil, dnsSettingError(key, "geoip 必须为布尔值")
					}
				case "geoip-code":
					if text, ok := item.(string); !ok || len(text) > 32 {
						return nil, dnsSettingError(key, "geoip-code 必须为字符串")
					}
				default:
					list, err := dnsStringList(item, key+"."+name)
					if err != nil {
						return nil, err
					}
					if name == "ipcidr" {
						for _, cidr := range list {
							if _, err := netip.ParsePrefix(cidr); err != nil {
								return nil, dnsSettingError(key, "ipcidr 包含无效 CIDR")
							}
						}
					}
				}
				cleaned[name] = item
			}
			value = cleaned
		}
		if !emptyDNSValue(value) {
			result[key] = value
		}
	}
	if len(result) == 0 {
		return nil, nil
	}
	return result, nil
}

func emptyDNSValue(value any) bool {
	switch value := value.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(value) == ""
	case []any:
		return len(value) == 0
	case []string:
		return len(value) == 0
	case map[string]any:
		return len(value) == 0
	}
	return false
}
func dnsInteger(value any) bool {
	switch n := value.(type) {
	case float64:
		return n >= 0 && n <= math.MaxInt32 && math.Trunc(n) == n
	case int:
		return n >= 0 && n <= math.MaxInt32
	case json.Number:
		v, err := n.Int64()
		return err == nil && v >= 0 && v <= math.MaxInt32
	}
	return false
}
func dnsSettingError(key, reason string) error {
	return failure("INVALID_SETTINGS", "DNS "+key+"："+reason, false)
}
func oneOf(value any, options ...string) bool {
	text, ok := value.(string)
	if !ok {
		return false
	}
	for _, option := range options {
		if text == option {
			return true
		}
	}
	return false
}
func dnsStringList(value any, key string) ([]string, error) {
	var result []string
	switch list := value.(type) {
	case []string:
		result = list
	case []any:
		for _, item := range list {
			text, ok := item.(string)
			if !ok {
				return nil, dnsSettingError(key, "必须为字符串数组")
			}
			result = append(result, text)
		}
	default:
		return nil, dnsSettingError(key, "必须为字符串数组")
	}
	if len(result) > 1024 {
		return nil, dnsSettingError(key, "数组不能超过 1024 项")
	}
	for _, text := range result {
		if strings.TrimSpace(text) == "" || len(text) > 2048 || strings.ContainsAny(text, "\r\n\x00") {
			return nil, dnsSettingError(key, "包含空白、过长或无效字符串")
		}
	}
	return result, nil
}
func validateDNSServers(servers []string, bootstrap bool) error {
	names, err := mdns.ParseNameServer(servers)
	if err != nil {
		return fmt.Errorf("%s", redactLog(err.Error()))
	}
	if bootstrap {
		for _, ns := range names {
			if ns.Net == "system" {
				continue
			}
			host, _, err := net.SplitHostPort(ns.Addr)
			if err != nil {
				u, e := url.Parse(ns.Addr)
				if e != nil {
					return fmt.Errorf("引导 DNS 必须为纯 IP 地址")
				}
				host = u.Hostname()
			}
			if net.ParseIP(host) == nil {
				return fmt.Errorf("引导 DNS 必须为纯 IP 地址或 system")
			}
		}
	}
	return nil
}

func mergeDNSOverrides(base, overrides map[string]any) {
	for key, value := range overrides {
		// 表单中一个 DNS 字段就是一项覆盖；非空映射/数组整体替换，
		// 不能保留用户未提供的旧 policy 或 fallback-filter 子项。
		base[key] = value
	}
}
