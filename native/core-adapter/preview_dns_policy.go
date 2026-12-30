package coreadapter

import (
	"context"
	"errors"
	"net/netip"
	"sort"
	"strings"
	"time"

	"github.com/metacubex/mihomo/component/trie"
	D "github.com/miekg/dns"
)

// 与运行时共用 Mihomo 的域名树语义。策略一旦命中就独占该次查询，即使整组
// 都失败，也不允许把专用域名转交给普通组或备用组。停核期间不加载全局资源。
func previewDNSPolicies(dns map[string]any, key string, main previewLookup) (previewLookup, error) {
	if !nonemptyPreviewValue(dns[key]) {
		return main, nil
	}
	policies, ok := dns[key].(map[string]any)
	if !ok {
		return nil, previewDNSUnsupported(key + " 格式")
	}
	tree := trie.New[previewLookup]()
	keys := make([]string, 0, len(policies))
	for k := range policies {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, pattern := range keys {
		lower := strings.ToLower(pattern)
		if strings.HasPrefix(lower, "rule-set:") || strings.HasPrefix(lower, "geosite:") {
			return nil, previewDNSUnsupported(key + " 依赖规则集或地理库")
		}
		values, ok := policies[pattern].([]any)
		if scalar, single := policies[pattern].(string); single {
			values, ok = []any{scalar}, true
		}
		if !ok || len(values) == 0 || len(values) > 32 {
			return nil, previewDNSUnsupported(key + " 上游")
		}
		group, err := previewDNSGroup(dns, values)
		if err != nil {
			return nil, err
		}
		for _, domain := range strings.Split(pattern, ",") {
			if err := tree.Insert(domain, group); err != nil {
				return nil, previewDNSUnsupported(key + " 域名")
			}
		}
	}
	tree.Optimize()
	return func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if match := tree.Search(entryDomainKey(host)); match != nil {
			return match.Data()(ctx, network, host)
		}
		return main(ctx, network, host)
	}, nil
}

// 仅普通 DNS 可以进入 fallback。规则集和 GeoIP 需要当前运行内核的数据库，
// 停核时无法等价判断的路由返回错误，不读取其他订阅的缓存。
func previewDNSFallback(dns map[string]any, main previewLookup) (previewLookup, error) {
	servers, err := previewDNSList(dns, "fallback")
	if err != nil {
		return nil, err
	}
	backup, err := previewDNSGroup(dns, servers)
	if err != nil {
		return nil, err
	}
	filter, ok := dns["fallback-filter"].(map[string]any)
	if !ok && dns["fallback-filter"] != nil {
		return nil, previewDNSUnsupported("fallback-filter 格式")
	}
	if nonemptyPreviewValue(filter["geosite"]) {
		return nil, previewDNSUnsupported("fallback-filter.geosite")
	}
	lazy, _ := dns["fallback-lazy-query"].(bool)
	geo, exists := filter["geoip"].(bool)
	requiresGeo := !exists || geo // 与内核一致，省略 geoip 时默认开启。
	var domains trie.DomainSetBuilder
	for _, key := range []string{"domain", "ipcidr"} {
		if _, ok := filter[key].([]any); !ok && filter[key] != nil {
			return nil, previewDNSUnsupported("fallback-filter." + key)
		}
	}
	patterns, _ := filter["domain"].([]any)
	for _, value := range patterns {
		domain, ok := value.(string)
		if !ok || domains.Insert(domain) != nil {
			return nil, previewDNSUnsupported("fallback-filter.domain")
		}
	}
	onlyBackup := domains.Build()
	var ranges []netip.Prefix
	cidrs, _ := filter["ipcidr"].([]any)
	for _, value := range cidrs {
		text, _ := value.(string)
		prefix, err := netip.ParsePrefix(text)
		if err != nil {
			return nil, previewDNSUnsupported("fallback-filter.ipcidr")
		}
		ranges = append(ranges, prefix)
	}
	useBackup := func(ips []netip.Addr) bool {
		for _, ip := range ips {
			for _, r := range ranges {
				if r.Contains(ip) {
					return true
				}
			}
		}
		return len(ips) == 0
	}
	// A 和 AAAA 各自决定是否进入备用组，避免 IPv4 应答掩盖 IPv6 查询失败。
	familyLookup := func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if len(patterns) > 0 && onlyBackup.MatchDomain(entryDomainKey(host)) {
			return backup(ctx, network, host)
		}
		if ctx.Value(previewDNSBudgetKey{}) == nil {
			ctx = context.WithValue(ctx, previewDNSBudgetKey{}, make(chan struct{}, 8))
		}
		type reply struct {
			ips []netip.Addr
			err error
		}
		var pending chan reply
		if !lazy {
			work, cancel := context.WithCancel(ctx)
			defer cancel()
			pending = make(chan reply, 1)
			go func() { ips, err := backup(work, network, host); pending <- reply{ips, err} }()
		}
		ips, primaryErr := main(ctx, network, host)
		if primaryErr == nil && !useBackup(ips) {
			// 主组没有返回 IP 或已命中显式排除网段时，走备用组不需要地理库。
			// 有可能保留主组结果时，必须先有能力判断地理规则。
			if requiresGeo {
				return nil, previewDNSUnsupported("fallback-filter.geoip")
			}
			return ips, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var result reply
		if pending != nil {
			result = <-pending
		} else {
			result.ips, result.err = backup(ctx, network, host)
		}
		if result.err != nil {
			return nil, errors.Join(primaryErr, result.err)
		}
		return result.ips, nil
	}
	return func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if network != "ip" {
			return familyLookup(ctx, network, host)
		}
		if ctx.Value(previewDNSBudgetKey{}) == nil {
			ctx = context.WithValue(ctx, previewDNSBudgetKey{}, make(chan struct{}, 8))
		}
		return lookupNodeFamilies(ctx, 100*time.Millisecond, func(qtype uint16) ([]netip.Addr, error) {
			if qtype == D.TypeA {
				return familyLookup(ctx, "ip4", host)
			}
			return familyLookup(ctx, "ip6", host)
		})
	}, nil
}
