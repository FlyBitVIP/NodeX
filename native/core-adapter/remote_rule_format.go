package coreadapter

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/klauspost/compress/zstd"
	"github.com/metacubex/mihomo/component/trie"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/rules"
	"github.com/metacubex/mihomo/rules/common"
	"github.com/metacubex/mihomo/rules/logic"
	ruleprovider "github.com/metacubex/mihomo/rules/provider"
	"go.yaml.in/yaml/v3"
)

const maxRemoteRuleBytes = 16 << 20
const maxRemoteMRSDecoded = 64 << 20

type remoteRuleContent struct {
	behavior string
	format   string
	data     []byte
}

var yamlRuleHeader = regexp.MustCompile(`^(?:payload|rules|"payload"|'payload'|"rules"|'rules')\s*:`)

// 按内容识别类型，扩展名 .txt 可以是 Clash Premium YAML、文本，甚至无扩展名的 MRS。
func normalizeRemoteRuleContent(data []byte, requestedBehavior, requestedFormat string) (remoteRuleContent, error) {
	if bytes.HasPrefix(data, []byte{0x28, 0xb5, 0x2f, 0xfd}) {
		behavior, err := remoteMRSBehavior(data)
		if err != nil {
			return remoteRuleContent{}, err
		}
		if requestedFormat != "" && requestedFormat != "mrs" || requestedBehavior != "" && requestedBehavior != behavior {
			return remoteRuleContent{}, errors.New("MRS 内容与所选规则类型或格式不匹配")
		}
		return remoteRuleContent{behavior, "mrs", data}, nil
	}
	if requestedFormat == "mrs" {
		return remoteRuleContent{}, errors.New("服务器返回的内容不是 Mihomo MRS 文件")
	}
	data = bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return remoteRuleContent{}, errors.New("规则文件需要 UTF-8 文本或 Mihomo MRS 格式")
	}
	lines := strings.Split(string(data), "\n")
	var first string
	for _, entry := range lines {
		if entry = strings.TrimSpace(entry); entry != "" && !strings.HasPrefix(entry, "#") && !strings.HasPrefix(entry, "//") {
			first = entry
			break
		}
	}
	if strings.HasPrefix(first, "<") {
		return remoteRuleContent{}, errors.New("服务器返回了网页，请填写规则文件的原始下载地址")
	}
	format := "text"
	if yamlRuleHeader.MatchString(first) || strings.HasPrefix(first, "{") ||
		strings.HasPrefix(first, "[") && !strings.EqualFold(first, "[Rule]") ||
		first == "---" || strings.HasPrefix(first, "%YAML") || strings.HasPrefix(first, "- ") {
		var parsed []string
		if first == "payload:" || first == "rules:" {
			parsed = remoteBlockRules(lines, first)
		}
		if parsed == nil {
			var err error
			parsed, err = remoteYAMLRules(data)
			if err != nil {
				return remoteRuleContent{}, err
			}
		}
		lines = parsed
		format = "yaml"
	}
	if requestedFormat != "" {
		// 同一规则源偶尔从 payload 改为纯文本，按实际读取后重新编码为已配置格式。
		format = requestedFormat
	}
	entries, behavior, err := classifyRemoteRules(lines, requestedBehavior)
	if err != nil {
		return remoteRuleContent{}, err
	}
	if format == "yaml" {
		// 写入内核逐行解析的标准 payload 格式，不为大型列表分配整棵 YAML 树。
		var result strings.Builder
		result.Grow(len(data))
		result.WriteString("payload:\n")
		for _, entry := range entries {
			result.WriteString("  - '")
			result.WriteString(strings.ReplaceAll(entry, "'", "''"))
			result.WriteString("'\n")
		}
		data = []byte(result.String())
	} else {
		data = []byte(strings.Join(entries, "\n") + "\n")
	}
	if len(data) > maxRemoteRuleBytes {
		return remoteRuleContent{}, errors.New("整理后的规则集超过 16 MiB")
	}
	return remoteRuleContent{behavior, format, data}, nil
}

// 公开规则源通常是一行一条的 YAML 集合。其他合法 YAML 写法交给 YAML 解析器。
func remoteBlockRules(lines []string, header string) []string {
	var values []string
	started, indent := false, -1
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if !started && trimmed == header {
			started = true
			continue
		}
		value, ok := strings.CutPrefix(trimmed, "- ")
		width := len(line) - len(strings.TrimLeft(line, " "))
		if !started || !ok || indent >= 0 && width != indent {
			return nil
		}
		indent = width
		value = strings.TrimSpace(value)
		if quoted, ok := strings.CutPrefix(value, "'"); ok {
			if value, ok = strings.CutSuffix(quoted, "'"); !ok || strings.ContainsRune(value, '\'') {
				return nil
			}
		} else if value == "" || strings.HasPrefix(value, "- ") || strings.ContainsAny(value[:1], "\"|>&*!{[") ||
			strings.Contains(value, " #") || strings.Contains(value, ": ") || strings.HasSuffix(value, ":") {
			return nil
		}
		values = append(values, value)
	}
	return values
}

func remoteYAMLRules(data []byte) ([]string, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal(data, &doc); err != nil || len(doc.Content) != 1 {
		return nil, errors.New("远程规则 YAML 格式无效")
	}
	root := doc.Content[0]
	if root.Kind == yaml.MappingNode {
		var list *yaml.Node
		for i := 0; i+1 < len(root.Content); i += 2 {
			key := root.Content[i].Value
			if key == "payload" || key == "rules" && list == nil {
				list = root.Content[i+1]
			}
		}
		root = list
	}
	if root == nil || root.Kind != yaml.SequenceNode {
		return nil, errors.New("规则 YAML 需要 payload 或 rules 列表")
	}
	lines := make([]string, len(root.Content))
	for i, node := range root.Content {
		if node.Kind != yaml.ScalarNode || node.Tag != "!!str" {
			return nil, fmt.Errorf("YAML 的第 %d 项规则不是文本", i+1)
		}
		lines[i] = node.Value
	}
	return lines, nil
}

func classifyRemoteRules(lines []string, requested string) ([]string, string, error) {
	type entry struct{ rule, kind string }
	entries := make([]entry, 0, len(lines))
	behavior := ""
	for i, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") || strings.HasPrefix(line, ";") || strings.EqualFold(line, "[Rule]") {
			continue
		}
		var kind string
		switch {
		case strings.ContainsFunc(line, func(c rune) bool { return unicode.IsControl(c) && c != '\t' }):
			return nil, "", fmt.Errorf("第 %d 项规则包含非法换行或控制字符", i+1)
		case strings.Contains(line, ","):
			typeName, payload, target, params := common.ParseRulePayload(line, false)
			if _, err := validateRemoteClassical(strings.ToUpper(typeName), payload, target, params, nil); err != nil {
				return nil, "", fmt.Errorf("第 %d 项经典规则类型或内容无效", i+1)
			}
			prefix, suffix, _ := strings.Cut(line, ",")
			line = strings.ToUpper(strings.TrimSpace(prefix)) + "," + suffix
			kind = "classical"
		default:
			if before, _, ok := strings.Cut(line, " #"); ok {
				line = strings.TrimSpace(before)
			}
			if ip, err := netip.ParseAddr(line); err == nil && ip.Zone() == "" {
				line = netip.PrefixFrom(ip, ip.BitLen()).String()
			}
			if _, err := netip.ParsePrefix(line); err == nil {
				kind = "ipcidr"
			} else if validRemoteRuleDomain(line) {
				kind = "domain"
			} else {
				return nil, "", fmt.Errorf("第 %d 项不是有效域名、IP 网段或 Mihomo 经典规则", i+1)
			}
		}
		if behavior == "" {
			behavior = kind
		} else if behavior != kind {
			behavior = "classical"
		}
		entries = append(entries, entry{line, kind})
	}
	if len(entries) == 0 {
		return nil, "", errors.New("服务器返回的规则列表没有有效规则")
	}
	if requested != "" {
		behavior = requested
	}
	result := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.kind == behavior {
			result = append(result, entry.rule)
			continue
		}
		if behavior != "classical" {
			return nil, "", errors.New("规则内容与所选类型不匹配，请使用自动识别或选择对应类型")
		}
		result = append(result, remoteEntryAsClassical(entry.kind, entry.rule))
	}
	return result, behavior, nil
}

func validRemoteRuleDomain(value string) bool {
	if len(value) == 0 || len(value) > 4096 {
		return false
	}
	for _, char := range value {
		if !unicode.IsLetter(char) && !unicode.IsNumber(char) && !strings.ContainsRune("_.-+*", char) {
			return false
		}
	}
	_, err := trie.ValidAndSplitDomain(value)
	return err == nil
}

func remoteEntryAsClassical(kind, line string) string {
	if kind == "ipcidr" {
		return "IP-CIDR," + line
	}
	if suffix, ok := strings.CutPrefix(line, "+."); ok && !strings.ContainsRune(suffix, '*') {
		return "DOMAIN-SUFFIX," + suffix
	}
	if strings.ContainsRune(line, '*') || strings.HasPrefix(line, ".") || strings.HasPrefix(line, "+.") {
		// Clash 的 * 只匹配一个域名段，. 前缀匹配任意深度的子域；保留两者区别。
		optionalSuffix := strings.HasPrefix(line, "+.")
		childOnly := strings.HasPrefix(line, ".")
		if optionalSuffix || childOnly {
			line = strings.TrimPrefix(strings.TrimPrefix(line, "+"), ".")
		}
		pattern := strings.ReplaceAll(regexp.QuoteMeta(line), `\*`, `[^.]+`)
		if optionalSuffix {
			pattern = `(?:[^.]+\.)*` + pattern
		} else if childOnly {
			pattern = `(?:[^.]+\.)+` + pattern
		}
		return "DOMAIN-REGEX,(?i)^" + pattern + "$"
	}
	return "DOMAIN," + line
}

// 检查真实 Mihomo 语法，但地理库资源只在核心应用配置时加载。
func validateRemoteClassical(kind, payload, target string, params []string, subRules map[string][]C.Rule) (C.Rule, error) {
	if payload == "" {
		return nil, errors.New("规则内容为空")
	}
	switch kind {
	case "MATCH", "RULE-SET", "SUB-RULE":
		return nil, errors.New("经典规则集不可嵌套规则集或定义兜底")
	case "GEOIP", "SRC-GEOIP", "GEOSITE", "IP-ASN", "SRC-IP-ASN":
		return rules.ParseRule("DOMAIN", "placeholder.invalid", target, nil, nil)
	case "AND":
		return logic.NewAND(payload, target, validateRemoteClassical)
	case "OR":
		return logic.NewOR(payload, target, validateRemoteClassical)
	case "NOT":
		return logic.NewNOT(payload, target, validateRemoteClassical)
	default:
		return rules.ParseRule(kind, payload, target, params, subRules)
	}
}

// 先校验 MRS 的各段长度，防止损坏的文件诱使内核按任意声明长度分配内存。
func remoteMRSBehavior(data []byte) (string, error) {
	return inspectRemoteMRS(data, false)
}

func inspectRemoteMRS(data []byte, preview bool) (string, error) {
	invalid := errors.New("Mihomo MRS 规则集无效或超过可解析大小")
	decoder, err := zstd.NewReader(bytes.NewReader(data), zstd.WithDecoderMaxMemory(maxRemoteMRSDecoded), zstd.WithDecoderConcurrency(1))
	if err != nil {
		return "", invalid
	}
	defer decoder.Close()
	body, err := io.ReadAll(io.LimitReader(decoder, maxRemoteMRSDecoded+1))
	if err != nil || len(body) < 22 || len(body) > maxRemoteMRSDecoded || !bytes.Equal(body[:4], ruleprovider.MrsMagicBytes[:]) {
		return "", invalid
	}
	count := binary.BigEndian.Uint64(body[5:13])
	extra := binary.BigEndian.Uint64(body[13:21])
	if count == 0 || count > maxRemoteMRSDecoded || extra >= uint64(len(body)-21) {
		return "", invalid
	}
	contents := body[21+int(extra):]
	if contents[0] != 1 {
		return "", invalid
	}
	contents = contents[1:]
	var name string
	var widths []uint64
	switch body[4] {
	case 0:
		name, widths = "domain", []uint64{8, 8, 1}
	case 1:
		name, widths = "ipcidr", []uint64{32}
	default:
		return "", invalid
	}
	var parts [][]byte
	for _, width := range widths {
		if len(contents) < 8 {
			return "", invalid
		}
		length := binary.BigEndian.Uint64(contents[:8])
		contents = contents[8:]
		if length == 0 || length > uint64(len(contents))/width {
			return "", invalid
		}
		end := int(length * width)
		parts = append(parts, contents[:end])
		contents = contents[end:]
	}
	if len(contents) != 0 || name == "domain" && !validRemoteMRSDomain(parts[0], parts[1], len(parts[2]), preview) {
		return "", invalid
	}
	if name == "ipcidr" {
		if preview && len(parts[0]) > 32*200_000 {
			return "", errors.New("MRS 网段过多，无法在规则页面预览")
		}
		for ranges := parts[0]; len(ranges) != 0; ranges = ranges[32:] {
			first := netip.AddrFrom16([16]byte(ranges[:16])).Unmap()
			last := netip.AddrFrom16([16]byte(ranges[16:32])).Unmap()
			if first.BitLen() != last.BitLen() || first.Compare(last) > 0 {
				return "", invalid
			}
		}
	}
	return name, nil
}

// MRS 域名集合的位图按广度优先排列。每个零代表一条子节点边，每个一结束当前节点。
// 先验证边和节点的数量与编码一致，避免损坏缓存被内核接受后在匹配时越界。
func validRemoteMRSDomain(leaves, edges []byte, labelCount int, preview bool) bool {
	nodeCount, bitCount := labelCount+1, labelCount*2+1
	if len(leaves)/8*64 < nodeCount || len(edges)/8 != (bitCount+63)/64 {
		return false
	}
	remaining := 1
	depth, level, nextLevel, node, output := 0, 1, 0, 0, 0
	for index := 0; index < bitCount; index += 64 {
		word := binary.BigEndian.Uint64(edges[index/64*8:])
		for bit := 0; bit < 64 && index+bit < bitCount; bit++ {
			if word&(uint64(1)<<bit) == 0 {
				remaining++
				nextLevel++
			} else {
				remaining--
				if preview {
					// 官方导出需要在内存中展开并排序域名，先限制树深度和总文本大小。
					leaf := binary.BigEndian.Uint64(leaves[node/64*8:]) & (uint64(1) << (node % 64))
					if leaf != 0 {
						output += depth + 1
					}
					if depth > 255 || output > maxRemoteRuleBytes {
						return false
					}
				}
				node++
				level--
				if level == 0 {
					depth++
					level, nextLevel = nextLevel, 0
				}
			}
			if remaining == 0 {
				return index+bit == bitCount-1
			}
		}
	}
	return false
}
