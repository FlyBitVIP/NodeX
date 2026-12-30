package coreadapter

import (
	"net"
	"net/netip"
	"regexp"
	"strings"
	"sync"

	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	D "github.com/miekg/dns"
)

// 仅在需要展示可能的映射地址时查一次订阅域名。热更新按 provider 版本刷新；
// 不持有 core 生命周期锁，普通公网地址的查询不会遍历节点与 provider。
type entryDomainIndex struct {
	mu        sync.Mutex
	static    map[string]C.Proxy
	providers map[string]P.ProxyProvider
	versions  map[string]uint32
	names     map[string]bool
}

func entryDomainKey(host string) string { return strings.ToLower(strings.TrimSuffix(host, ".")) }
func (index *entryDomainIndex) has(host string) bool {
	if index == nil {
		return false
	}
	index.mu.Lock()
	defer index.mu.Unlock()
	stale := index.names == nil
	for name, p := range index.providers {
		if p.Version() != index.versions[name] {
			stale = true
			break
		}
	}
	if stale {
		names := map[string]bool{}
		add := func(p C.Proxy) {
			if p == nil || isGroup(p.Type()) {
				return
			}
			host, _, err := net.SplitHostPort(p.Addr())
			if err == nil && host != "" {
				names[entryDomainKey(host)] = true
			}
		}
		for _, p := range index.static {
			add(p)
		}
		versions := make(map[string]uint32, len(index.providers))
		for name, provider := range index.providers {
			versions[name] = provider.Version()
			for _, p := range provider.Proxies() {
				add(p)
			}
		}
		index.names, index.versions = names, versions
	}
	return index.names[entryDomainKey(host)]
}

// 对外层常用测试保留段直接隐藏，对自定义 IPv4/IPv6 池使用该代内核已分配
// 映射判定；不能把宽地址池内从未分配的合法内网、公网或回环地址都抹掉。
func entryMapped(ip netip.Addr, mapper resolver.Enhancer) bool {
	ip = ip.Unmap()
	return ip.IsValid() && (dnsBenchmarkRange.Contains(ip) || mapper != nil && mapper.IsFakeIP(ip) && mapper.IsExistFakeIP(ip))
}

func (s *dnsResolverScope) hostMapper() resolver.Enhancer {
	if s == nil {
		return nil
	}
	return s.mapper
}

// 创建对外地址切片。CNAME 可以保留，但不能把仅有 CNAME 的记录称为已获入口 IP。
func visibleEntryAnswers(values []string, mapper resolver.Enhancer) (visible []string, families []uint16) {
	visible = make([]string, 0, len(values))
	var v4, v6 bool
	for _, value := range values {
		ip, err := netip.ParseAddr(value)
		if err == nil && entryMapped(ip, mapper) {
			if ip.Unmap().Is4() {
				v4 = true
			} else {
				v6 = true
			}
		} else {
			visible = append(visible, value)
		}
	}
	if v4 {
		families = append(families, D.TypeA)
	}
	if v6 {
		families = append(families, D.TypeAAAA)
	}
	return
}
func hasEntryAddress(values []string) bool {
	for _, v := range values {
		if _, err := netip.ParseAddr(v); err == nil {
			return true
		}
	}
	return false
}

var textAddressToken = regexp.MustCompile(`\[[0-9a-fA-F:.%]+\](?::[0-9]+)?|(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]+)?|(?:[0-9a-fA-F]{0,4}:){2,}[0-9a-fA-F:.]*`)

// 内核错误常包含 dial tcp <映射地址>:port。即使地址字段已处理，错误正文也不能泄露映射。
func visibleEntryText(message string, mapper resolver.Enhancer) string {
	return textAddressToken.ReplaceAllStringFunc(message, func(word string) string {
		value := strings.TrimRight(word, ".,")
		if p, err := netip.ParseAddrPort(value); err == nil && entryMapped(p.Addr(), mapper) {
			return "节点入口"
		}
		if ip, err := netip.ParseAddr(strings.Trim(value, "[]")); err == nil && entryMapped(ip, mapper) {
			return "节点入口"
		}
		// 最后一个冒号可能是错误信息的分隔符，而非 IPv6 地址的一部分。
		if v := strings.TrimSuffix(value, ":"); v != value {
			if ip, err := netip.ParseAddr(v); err == nil && entryMapped(ip, mapper) {
				return "节点入口:"
			}
		}
		return word
	})
}
