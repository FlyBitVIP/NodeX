package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	C "github.com/metacubex/mihomo/constant"
)

// IPQuery 的 /:ip 接口按指定 IP 查询元信息，不依赖查询请求本身的出口。
// 文档：https://ipquery.io/developers/api 与 /developers/fields。
// 风险分值范围为 0～100，缺失字段、机房或代理标记均不能推出低风险结论。
func parseEgressMetadata(body []byte, expected string) (EgressResult, error) {
	var input struct {
		IP  string `json:"ip"`
		ISP struct {
			Org string `json:"org"`
			ISP string `json:"isp"`
		} `json:"isp"`
		Location struct {
			Country     string `json:"country"`
			CountryCode string `json:"country_code"`
			Region      string `json:"state"`
			City        string `json:"city"`
		} `json:"location"`
		Risk json.RawMessage `json:"risk"`
	}
	if json.Unmarshal(body, &input) != nil {
		return EgressResult{}, fmt.Errorf("出口信息响应无效")
	}
	ip, err := netip.ParseAddr(input.IP)
	wanted, wantedErr := netip.ParseAddr(expected)
	if err != nil || wantedErr != nil || ip.Unmap() != wanted.Unmap() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return EgressResult{}, fmt.Errorf("出口信息与本次IP不一致")
	}
	clean := func(value string, limit int) string {
		if !utf8.ValidString(value) || strings.IndexFunc(value, unicode.IsControl) >= 0 {
			return ""
		}
		value = strings.TrimSpace(value)
		if utf8.RuneCountInString(value) > limit {
			return string([]rune(value)[:limit])
		}
		return value
	}
	result := EgressResult{IP: expected, MetadataSource: "ipquery", Organization: clean(input.ISP.Org, 200), Country: clean(input.Location.Country, 100), Region: clean(input.Location.Region, 100), City: clean(input.Location.City, 100)}
	if result.Organization == "" {
		result.Organization = clean(input.ISP.ISP, 200)
	}
	code := strings.ToUpper(input.Location.CountryCode)
	if len(code) == 2 && code[0] >= 'A' && code[0] <= 'Z' && code[1] >= 'A' && code[1] <= 'Z' {
		result.CountryCode = code
	}
	var risk struct {
		Score   *int  `json:"risk_score"`
		Hosting *bool `json:"is_datacenter"`
		Mobile  *bool `json:"is_mobile"`
	}
	if json.Unmarshal(input.Risk, &risk) == nil {
		if risk.Score != nil && *risk.Score >= 0 && *risk.Score <= 100 {
			result.RiskScore = risk.Score
		}
		if risk.Hosting != nil && *risk.Hosting {
			result.IPType = "hosting"
		} else if risk.Mobile != nil && *risk.Mobile {
			result.IPType = "mobile"
		} else if risk.Hosting != nil && risk.Mobile != nil {
			result.IPType = "other"
		}
	}
	result.Quality, _ = parseIPQuality("ipQuery", expected, body)
	return result, nil
}

func copyEgressMetadata(result *EgressResult, metadata EgressResult) {
	result.Organization, result.IPType, result.RiskScore, result.MetadataSource = metadata.Organization, metadata.IPType, metadata.RiskScore, metadata.MetadataSource
	result.Quality = nil
	if metadata.Quality != nil && qualityIPMatches(metadata.Quality.IP, result.IP) {
		quality := *metadata.Quality
		result.Quality = &quality
	}
	// 地区估计与 Cloudflare 的国家信息冲突时，省略不匹配的城市。
	if result.CountryCode == "" || metadata.CountryCode == result.CountryCode {
		if metadata.CountryCode != "" {
			result.CountryCode = metadata.CountryCode
		}
		result.Country, result.Region, result.City = metadata.Country, metadata.Region, metadata.City
	}
}

// 元信息查询超时、受限或格式无效时仍返回出口 IP。
// 网络请求在生命周期锁外执行，总超时 8 秒，辅助请求另限 3 秒。
func lookupEgressMetadata(parent context.Context, result *EgressResult, endpoint string) {
	lookupEgressMetadataThroughProxy(parent, result, endpoint, nil)
}

// 显式指定出口时，元信息查询使用相同目标，
// 避免分流规则将辅助请求改为直连或拒绝。
func lookupEgressMetadataThroughProxy(parent context.Context, result *EgressResult, endpoint string, proxy C.Proxy) {
	lookupEgressMetadataThroughProxyWithQuality(parent, result, proxy, ipQueryQualityOptions(result.IP, endpoint))
}

func lookupEgressMetadataThroughProxyWithQuality(parent context.Context, result *EgressResult, proxy C.Proxy, options qualityLookupOptions) {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	quality, info := lookupIPQuality(ctx, result.IP, options, func(ctx context.Context, source ipQualitySource) ([]byte, error) {
		return fetchIPQuality(ctx, source, proxy)
	})
	if info != nil {
		copyEgressMetadata(result, *info)
	}
	result.Quality = quality
}
