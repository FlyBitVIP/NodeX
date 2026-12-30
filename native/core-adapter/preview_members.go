package coreadapter

import (
	"slices"
	"strings"
	"time"

	"github.com/dlclark/regexp2"
)

// 只验证用户实际选中的一跳，不为离线测速初始化远程集合或健康检查。
// use 仅可引用本配置内有明确来源的 inline 成员，不能拿其他集合的同名节点代替。
func (config *preparedPreviewConfig) hasPreviewMember(groupName, member string) bool {
	groups, _ := config.raw["proxy-groups"].([]any)
	var group map[string]any
	item, node := config.nodes[member]
	if item.duplicate || item.inlineOverride {
		return false
	}
	kind, _ := item.row["type"].(string)
	for _, row := range groups {
		g, _ := row.(map[string]any)
		if g["name"] == groupName {
			group = g
		}
		if g["name"] == member {
			if node {
				return false
			}
			kind, _ = g["type"].(string)
		}
	}
	switch group["type"] {
	case "select", "url-test", "fallback":
	default:
		return false
	}
	if kind == "" {
		return false
	}
	explicit, _ := group["proxies"].([]any)
	listed := slices.Contains(explicit, any(member))
	all := group["include-all"] == true
	if item.provider != nil {
		use, _ := group["use"].([]any)
		if !all && group["include-all-providers"] != true && !slices.Contains(use, any(item.providerName)) {
			return false
		}
		if !previewFilterAccepts(item.provider, member, kind, true) {
			return false
		}
		listed = false
	} else if !listed && (!node || (!all && group["include-all-proxies"] != true)) {
		return false
	}
	// provider 按原始配置类型过滤，组内则使用运行时的 AdapterType 名称。
	switch kind {
	case "ss":
		kind = "Shadowsocks"
	case "ssr":
		kind = "ShadowsocksR"
	case "gost-relay":
		kind = "GostRelay"
	case "select":
		kind = "Selector"
	case "url-test":
		kind = "URLTest"
	}
	return previewFilterAccepts(group, member, kind, !listed)
}

// 显式 proxies 不受组的包含过滤器限制。排除条件始终生效。
// 跟随 Mihomo 的正则方言，表达式无效或超时则交给已连接的内核判断。
func previewFilterAccepts(row map[string]any, name, kind string, checkInclude bool) bool {
	if raw, ok := row["exclude-type"].(string); ok {
		for _, excluded := range strings.Split(raw, "|") {
			if strings.EqualFold(kind, excluded) {
				return false
			}
		}
	}
	for _, key := range []string{"filter", "exclude-filter"} {
		if key == "filter" && !checkInclude {
			continue
		}
		source, _ := row[key].(string)
		if source == "" {
			continue
		}
		matched := false
		for _, expression := range strings.Split(source, "\x60") {
			re, err := regexp2.Compile(expression, regexp2.None)
			if err != nil {
				return false
			}
			re.MatchTimeout = 100 * time.Millisecond
			matched, err = re.MatchString(name)
			if err != nil {
				return false
			}
			if matched {
				break
			}
		}
		if matched != (key == "filter") {
			return false
		}
	}
	return true
}
