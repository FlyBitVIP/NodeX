package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"time"

	mhttp "github.com/metacubex/http"
	C "github.com/metacubex/mihomo/constant"
)

type EgressResult struct {
	Quality        *IPQuality `json:"quality,omitempty"`
	Organization   string     `json:"organization,omitempty"`
	IPType         string     `json:"ipType,omitempty"`
	RiskScore      *int       `json:"riskScore,omitempty"`
	MetadataSource string     `json:"metadataSource,omitempty"`
	Country        string     `json:"country,omitempty"`
	CountryCode    string     `json:"countryCode,omitempty"`
	Region         string     `json:"region,omitempty"`
	City           string     `json:"city,omitempty"`
	Chain          []string   `json:"chain,omitempty"`
	Status         string     `json:"status"`
	IP             string     `json:"ip,omitempty"`
	Group          string     `json:"group,omitempty"`
	Mode           string     `json:"mode"`
	Kind           string     `json:"kind"`
	CheckedAt      string     `json:"checkedAt,omitempty"`
	ExpiresAt      string     `json:"expiresAt,omitempty"`
	Error          string     `json:"error,omitempty"`
	Cached         bool       `json:"cached"`
}

type egressCacheEntry struct {
	result          EgressResult
	checked         time.Time
	metadataChecked time.Time
}

const (
	ipv4EgressEndpoint   = "https://api-ipv4.ip.sb/ip"
	ipv6EgressEndpoint   = "https://api-ipv6.ip.sb/ip"
	directBackupEndpoint = "https://myip.ipip.net/"
)

type directObservation struct {
	proxy           C.Proxy
	endpoint        string
	network         string
	lookupAddresses func(context.Context, string) ([]netip.Addr, error)
}

// 只有确认物理网络无 IPv4 时才改用 IP.SB 的 IPv6 地址回显。
func directEgressEndpoint(ipv6Only bool) string {
	if ipv6Only {
		return ipv6EgressEndpoint
	}
	return ipv4EgressEndpoint
}

// 仅用于显式出口查询，不参与每秒快照。缓存按代次、模式、分组及当前选择隔离，
// 网络请求在生命周期锁外执行，旧配置返回的结果不会被写到新配置。
func (e *Engine) egress(payload string) (any, error) {
	return e.egressAtWithQuality(payload, ipv4EgressEndpoint, "https://api.ipquery.io/", defaultQualityLookupOptions)
}

// 仅测试可指定查询端点，RPC 与订阅使用固定端点。
func (e *Engine) egressAt(payload, endpoint, metadataEndpoint string) (any, error) {
	// 测试只访问指定的 IPQuery 服务。
	return e.egressAtWithQuality(payload, endpoint, metadataEndpoint, ipQueryQualityOptions)
}

func (e *Engine) egressAtWithQuality(payload, endpoint, metadataEndpoint string, qualityOptions func(string, string) qualityLookupOptions) (any, error) {
	var options struct {
		Group           string   `json:"group"`
		Force           bool     `json:"force"`
		PhysicalNetwork uint64   `json:"physicalNetwork"`
		IPv6Only        bool     `json:"ipv6Only"`
		PhysicalDNS     []string `json:"physicalDNS"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	e.mu.Lock()
	result := EgressResult{Status: "not_connected", Mode: e.mode, Kind: "proxy"}
	if e.state != "running" {
		e.mu.Unlock()
		return result, nil
	}
	// 显式指定节点或策略组时，仅对本次查询选路，不修改全局模式或策略组选择。
	// 未指定目标时使用当前分流规则。
	var proxy C.Proxy
	// 直连模式忽略界面传入的策略组，避免切换时复用上个出口。
	if e.mode == "direct" {
		options.Group = "DIRECT"
		result.Kind = "direct"
	}
	if options.Group != "" {
		proxy = allProxies()[options.Group]
		if proxy == nil {
			e.mu.Unlock()
			return nil, failure("EGRESS_TARGET_NOT_FOUND", "出口检测目标已不存在，请重新选择节点或策略组", false)
		}
	}
	key := e.egressKeyLocked(options.Group)
	direct := e.mode == "direct" && endpoint == ipv4EgressEndpoint
	binding := directObservation{proxy: proxy, endpoint: endpoint}
	if direct {
		var err error
		binding, err = directObservationRoute(proxy, options.PhysicalNetwork, options.IPv6Only, options.PhysicalDNS)
		if err != nil {
			e.mu.Unlock()
			return nil, err
		}
	}
	cacheKey := key + binding.network
	cached, hadCached := e.egressCache[cacheKey]
	if hadCached && time.Since(cached.checked) < 60*time.Second && (!options.Force || time.Since(cached.checked) < 5*time.Second) {
		e.mu.Unlock()
		cached.result.Cached = true
		return cached.result, nil
	}
	if e.egressBusy {
		e.mu.Unlock()
		return nil, failure("EGRESS_BUSY", "出口查询进行中，请稍后重试", true)
	}
	e.egressBusy = true
	e.mu.Unlock()
	defer func() { e.mu.Lock(); e.egressBusy = false; e.mu.Unlock() }()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	result = binding.lookup(ctx, result)
	metadataChecked := time.Time{}
	if result.Status == "ok" {
		// 组织/风险是指定IP的辅助信息，不重新猜测出口，也不影响已成功的IP结果。
		// 同一路由、同一出口的元信息最多每30分钟刷新；缺失数据短暂缓存避免重试风暴。
		lifetime := 30 * time.Minute
		if cached.result.Quality == nil {
			lifetime = 5 * time.Minute
		}
		if hadCached && cached.result.IP == result.IP && !cached.metadataChecked.IsZero() && time.Since(cached.metadataChecked) < lifetime && !options.Force {
			copyEgressMetadata(&result, cached.result)
			metadataChecked = cached.metadataChecked
		} else {
			lookupEgressMetadataThroughProxyWithQuality(ctx, &result, binding.proxy, qualityOptions(result.IP, metadataEndpoint))
			metadataChecked = time.Now()
		}
	}
	e.mu.Lock()
	if e.state != "running" || e.egressKeyLocked(options.Group) != key {
		e.mu.Unlock()
		return nil, failure("STALE_OPERATION", "出口查询期间配置或节点选择发生变化，已丢弃旧结果", true)
	}
	if e.egressCache == nil || len(e.egressCache) >= 16 {
		e.egressCache = map[string]egressCacheEntry{}
	}
	if direct {
		latest, err := directObservationRoute(proxy, options.PhysicalNetwork, options.IPv6Only, options.PhysicalDNS)
		if err != nil || latest.network != binding.network {
			e.mu.Unlock()
			return nil, failure("STALE_OPERATION", "直连检测期间联网接口发生变化，请重试", true)
		}
	}
	e.egressCache[cacheKey] = egressCacheEntry{result: result, checked: time.Now(), metadataChecked: metadataChecked}
	e.mu.Unlock()
	return result, nil
}

func (e *Engine) egressKeyLocked(group string) string {
	// 显式目标只关心其依赖链，不能因无关自动组的 Now 更新丢弃当前有效结果。
	// 未指定目标时由规则选路，缓存键包含所有策略组的选择。
	var dependencies any
	if group != "" {
		dependencies = egressProxyDependencies(group)
	} else {
		dependencies = currentSelections()
	}
	selections, _ := json.Marshal(dependencies)
	return fmt.Sprintf("%d/%s/%s/%s/%s", e.generation, e.revision, e.mode, group, selections)
}

// 仅遍历选择和连接依赖，不调用 URLTest/Unwrap(touch=true)，不改变健康历史。
// 负载均衡没有单一 Now，需保留其全部可选子链；provider 替换同名入口时 Addr
// 也进入指纹，避免把旧地址探测结果复用给新的实际入口。
func egressProxyDependencies(group string) map[string]any {
	proxies := allProxies()
	result := map[string]any{}
	var visit func(string)
	visit = func(name string) {
		if _, seen := result[name]; seen {
			return
		}
		proxy := proxies[name]
		if proxy == nil {
			result[name] = nil
			return
		}
		// provider 可能用同名、同地址的新实例替换旧凭据/拨号参数。实例标识
		// 仅留在本进程内存指纹中，不序列化认证配置，也不改变代理生命周期。
		entry := map[string]any{"address": proxy.Addr(), "type": proxy.Type().String(), "instance": fmt.Sprintf("%p", proxy)}
		result[name] = entry
		current := ""
		if selected, ok := proxy.Adapter().(interface{ Now() string }); ok {
			current = selected.Now()
		}
		// LoadBalance 的 Now 返回空字符串，依赖检查仍需覆盖全部候选成员。
		if current != "" {
			entry["now"] = current
			visit(current)
		} else if isGroup(proxy.Type()) {
			var data struct {
				All []string `json:"all"`
			}
			if raw, err := proxy.Adapter().MarshalJSON(); err == nil && json.Unmarshal(raw, &data) == nil {
				entry["all"] = data.All
				for _, member := range data.All {
					visit(member)
				}
			}
		}
		if dialer := proxy.ProxyInfo().DialerProxy; dialer != "" {
			entry["dialer"] = dialer
			visit(dialer)
		}
	}
	visit(group)
	return result
}

func lookupEgress(ctx context.Context, proxy C.Proxy, result EgressResult, address string) EgressResult {
	return lookupEgressIP(ctx, proxy, result, address, netip.Addr{})
}

func lookupEgressIP(ctx context.Context, proxy C.Proxy, result EgressResult, address string, target netip.Addr) EgressResult {
	metadata, err := metadataForURL(address)
	if err == nil {
		if target.IsValid() {
			// TCP 拨指定地址，HTTPS 的 Host/SNI 和证书校验仍使用原始回显域名。
			metadata.Host, metadata.DstIP = "", target
		}
		var conn C.Conn
		conn, err = dialProbe(ctx, proxy, metadata)
		if err == nil {
			defer conn.Close()
			result.Chain = append([]string(nil), conn.Chains()...)
			if proxy != nil {
				result.Group = proxy.Name()
			} else if len(result.Chain) > 0 {
				result.Group = result.Chain[len(result.Chain)-1]
			}
			// 实际连接链明确为 DIRECT 时才标记直连，不以系统公网 IP 代替代理出口。
			for _, hop := range conn.Chains() {
				if hop == "DIRECT" {
					result.Kind = "direct"
				}
			}
			var response *mhttp.Response
			response, err = requestEgressThroughConn(ctx, conn, address)
			if err == nil {
				var body []byte
				body, err = readBoundedBody(response.Body)
				if err == nil && response.StatusCode != 200 {
					err = fmt.Errorf("出口查询返回 HTTP %d", response.StatusCode)
				}
				if err == nil {
					result.IP, result.CountryCode, err = parseEgressResponse(body)
				}
			}
		}
	}
	return finishEgressResult(result, err)
}

func finishEgressResult(result EgressResult, err error) EgressResult {
	now := time.Now().UTC()
	result.Cached = false
	result.CheckedAt = now.Format(time.RFC3339Nano)
	result.ExpiresAt = now.Add(60 * time.Second).Format(time.RFC3339Nano)
	if err != nil {
		result.Status = "error"
		result.Error = egressErrorMessage(err)
		result.IP = ""
	} else {
		result.Status = "ok"
		result.Error = ""
	}
	return result
}

func (route directObservation) lookup(ctx context.Context, initial EgressResult) EgressResult {
	if route.lookupAddresses == nil {
		return lookupEgress(ctx, route.proxy, initial, route.endpoint)
	}
	primary, cancel := context.WithTimeout(ctx, 5*time.Second)
	result := route.lookupOnUplink(primary, initial, route.endpoint)
	cancel()
	if result.Status == "ok" || ctx.Err() != nil {
		return result
	}
	if backup := route.lookupOnUplink(ctx, initial, directBackupEndpoint); backup.Status == "ok" {
		return backup
	}
	return result
}

// 域名解析和拨号使用同一个物理网络。只将解析结果传给 TCP，保留 TLS 校验的原域名。
func (route directObservation) lookupOnUplink(ctx context.Context, initial EgressResult, endpoint string) EgressResult {
	metadata, err := metadataForURL(endpoint)
	if err != nil {
		return finishEgressResult(initial, err)
	}
	addresses, err := route.lookupAddresses(ctx, metadata.Host)
	if err != nil {
		return finishEgressResult(initial, err)
	}
	result := finishEgressResult(initial, fmt.Errorf("当前联网接口未返回出口检测服务的有效地址"))
	for _, addr := range addresses {
		attempt, stop := context.WithTimeout(ctx, 2500*time.Millisecond)
		result = lookupEgressIP(attempt, route.proxy, initial, endpoint, addr)
		stop()
		if result.Status == "ok" || ctx.Err() != nil {
			break
		}
	}
	return result
}

// 仅解析受信任回显域名，DNS 服务器来自同一系统接口。限制查询数量与单次耗时。
func physicalEchoAddresses(ctx context.Context, host string, dns []string, ipv6Only bool, dial func(context.Context, string, string) (net.Conn, error)) ([]netip.Addr, error) {
	family := "ip4"
	if ipv6Only {
		family = "ip6"
	}
	for _, server := range dns[:min(len(dns), 3)] {
		addr, err := netip.ParseAddr(server)
		if err != nil || addr.IsLoopback() || addr.IsUnspecified() {
			continue
		}
		resolver := net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return dial(ctx, network, net.JoinHostPort(addr.String(), "53"))
		}}
		query, stop := context.WithTimeout(ctx, time.Second)
		answers, err := resolver.LookupNetIP(query, family, host+".")
		stop()
		if err == nil {
			valid := answers[:0]
			for _, answer := range answers {
				ip := answer.Unmap()
				if ip.IsGlobalUnicast() && !ip.IsPrivate() && !dnsBenchmarkRange.Contains(ip) {
					valid = append(valid, ip)
				}
			}
			if len(valid) != 0 {
				return valid, nil
			}
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, fmt.Errorf("当前联网接口未返回出口检测服务的有效地址")
}

// IP.SB 返回单个纯文本地址。服务状态仍使用 Cloudflare trace 的 loc，colo 只是接入机房。
func parseEgressResponse(body []byte) (string, string, error) {
	var data struct {
		IP string `json:"ip"`
	}
	text := strings.TrimSpace(string(body))
	if _, err := netip.ParseAddr(text); err == nil {
		data.IP = text
	} else {
		_ = json.Unmarshal(body, &data)
	}
	if data.IP == "" {
		// IPIP.NET 文本协议为「当前 IP：地址 来自于：地区」；只取明确标注的首字段。
		if ipip, ok := strings.CutPrefix(text, "当前 IP："); ok {
			if words := strings.Fields(ipip); len(words) > 0 {
				data.IP = words[0]
			}
		}
	}
	country := ""
	if data.IP == "" {
		for _, line := range strings.Split(text, "\n") {
			key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
			if !ok {
				continue
			}
			switch key {
			case "ip":
				data.IP = value
			case "loc":
				country = strings.ToUpper(value)
			}
		}
	}
	ip, err := netip.ParseAddr(strings.TrimSpace(data.IP))
	if err != nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return "", "", fmt.Errorf("出口查询没有返回有效公网 IP")
	}
	if len(country) != 2 || country[0] < 'A' || country[0] > 'Z' || country[1] < 'A' || country[1] > 'Z' {
		country = ""
	}
	return ip.String(), country, nil
}
