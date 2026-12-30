package coreadapter

import (
	"context"
	"encoding/json"
	"io"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	mhttp "github.com/metacubex/http"
	C "github.com/metacubex/mihomo/constant"
)

// IPQuality 按出口类型和标记分级，忽略原始风险分值。
// 缺少类型时只有明确的 Tor/滥用标记能得出风险结论，不能默认住宅/优。
type IPQuality struct {
	IP           string `json:"ip"`
	Source       string `json:"source"`
	Type         string `json:"type,omitempty"`
	Level        string `json:"level"`
	Organization string `json:"organization,omitempty"`
	ASN          uint32 `json:"asn,omitempty"`
	IsProxy      bool   `json:"isProxy"`
	IsVPN        bool   `json:"isVpn"`
	IsTor        bool   `json:"isTor"`
	IsAbuser     bool   `json:"isAbuser"`
}

type ipQualitySource struct {
	name    string
	address string
}

type qualityLookupOptions struct {
	waves [][]ipQualitySource
	hedge time.Duration
}

// 首批来源并发查询，仅在上一批未成功时启动后备查询，最多使用六个来源。
// ip-api.com 的免费接口使用 HTTP，无需 API 密钥。
func defaultQualityLookupOptions(ip, ipQueryEndpoint string) qualityLookupOptions {
	return qualityLookupOptions{hedge: time.Second, waves: [][]ipQualitySource{
		{{"identMe", "https://ident.me/json"}, {"ipApiCom", "http://ip-api.com/json/" + ip + "?fields=status,query,isp,org,as,mobile,proxy,hosting"}, {"ipQuery", ipQueryEndpoint + ip + "?format=json"}},
		{{"ipLocate", "https://iplocate.io/api/lookup/" + ip}},
		{{"ipApiIs", "https://api.ipapi.is/?q=" + ip}},
		{{"proxyCheck", "https://proxycheck.io/v3/" + ip}},
	}}
}

func ipQueryQualityOptions(ip, endpoint string) qualityLookupOptions {
	return qualityLookupOptions{waves: [][]ipQualitySource{{{"ipQuery", endpoint + ip + "?format=json"}}}}
}

type qualitySourceError string

func (e qualitySourceError) Error() string { return string(e) }

func qualityIPMatches(raw any, expected string) bool {
	value, ok := raw.(string)
	ip, err := netip.ParseAddr(value)
	wanted, wantedErr := netip.ParseAddr(expected)
	return ok && err == nil && wantedErr == nil && ip.Unmap() == wanted.Unmap() && ip.IsGlobalUnicast() && !ip.IsPrivate()
}

func qualityText(raw any, limit int) string {
	value, ok := raw.(string)
	if !ok || !utf8.ValidString(value) || strings.IndexFunc(value, unicode.IsControl) >= 0 {
		return ""
	}
	value = strings.TrimSpace(value)
	if utf8.RuneCountInString(value) > limit {
		value = string([]rune(value)[:limit])
	}
	return value
}

func qualityObject(value any) map[string]any {
	object, _ := value.(map[string]any)
	return object
}

func qualityFlag(value any) bool { return value == true }

func qualityDeclaredType(value any) string {
	switch value {
	case "isp", "residential":
		return "residential"
	case "business", "education", "government", "banking":
		return "business"
	case "hosting":
		return "hosting"
	case "mobile":
		return "mobile"
	}
	return ""
}

func qualityFirst(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func qualityPickType(hosting, mobile bool, declared string) string {
	if hosting || declared == "hosting" {
		return "hosting"
	}
	if mobile {
		return "mobile"
	}
	return declared
}

var qualityASNNumber = regexp.MustCompile(`\d+`)

func qualityASN(value any) uint32 {
	var text string
	switch v := value.(type) {
	case json.Number:
		text = string(v)
	case string:
		text = qualityASNNumber.FindString(v)
	default:
		return 0
	}
	number, err := strconv.ParseUint(text, 10, 32)
	if err != nil {
		return 0
	}
	return uint32(number)
}

// 每个结果都与已成功确认的出口 IP 绑定。除显式 IP 参数外还校验响应 IP；
// ProxyCheck 的对应 IP 键本身即为响应作用域，不能把其他 IP 的记录移植过来。
func parseIPQuality(source, expected string, body []byte) (*IPQuality, error) {
	var input map[string]any
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.UseNumber()
	if decoder.Decode(&input) != nil || input == nil || decoder.Decode(new(any)) != io.EOF {
		return nil, qualitySourceError("failed")
	}
	quality := &IPQuality{IP: expected, Source: source}
	if source != "proxyCheck" {
		field := "ip"
		if source == "ipApiCom" {
			field = "query"
		}
		if !qualityIPMatches(input[field], expected) {
			return nil, qualitySourceError("ip_mismatch")
		}
	}
	switch source {
	case "identMe":
		quality.Type = qualityDeclaredType(input["type"])
		quality.Organization, quality.ASN = qualityText(input["aso"], 200), qualityASN(input["asn"])
	case "ipApiCom":
		if input["status"] != "success" {
			return nil, qualitySourceError("failed")
		}
		quality.Type = qualityPickType(qualityFlag(input["hosting"]), qualityFlag(input["mobile"]), "")
		quality.Organization = qualityFirst(qualityText(input["org"], 200), qualityText(input["isp"], 200))
		quality.ASN, quality.IsProxy = qualityASN(input["as"]), qualityFlag(input["proxy"])
	case "ipQuery":
		risk, isp := qualityObject(input["risk"]), qualityObject(input["isp"])
		quality.Type = qualityPickType(qualityFlag(risk["is_datacenter"]), qualityFlag(risk["is_mobile"]), "")
		quality.Organization = qualityFirst(qualityText(isp["org"], 200), qualityText(isp["isp"], 200))
		quality.ASN = qualityASN(isp["asn"])
		quality.IsProxy, quality.IsVPN, quality.IsTor, quality.IsAbuser = qualityFlag(risk["is_proxy"]), qualityFlag(risk["is_vpn"]), qualityFlag(risk["is_tor"]), qualityFlag(risk["is_abuser"])
	case "ipLocate":
		privacy, company, asn := qualityObject(input["privacy"]), qualityObject(input["company"]), qualityObject(input["asn"])
		quality.Type = qualityPickType(qualityFlag(privacy["is_hosting"]), false, qualityFirst(qualityDeclaredType(company["type"]), qualityDeclaredType(asn["type"])))
		quality.Organization = qualityFirst(qualityText(company["name"], 200), qualityText(asn["name"], 200))
		quality.ASN = qualityASN(asn["asn"])
		quality.IsProxy, quality.IsVPN, quality.IsTor, quality.IsAbuser = qualityFlag(privacy["is_proxy"]), qualityFlag(privacy["is_vpn"]), qualityFlag(privacy["is_tor"]), qualityFlag(privacy["is_abuser"])
	case "ipApiIs":
		company, asn := qualityObject(input["company"]), qualityObject(input["asn"])
		quality.Type = qualityPickType(qualityFlag(input["is_datacenter"]), qualityFlag(input["is_mobile"]), qualityFirst(qualityDeclaredType(company["type"]), qualityDeclaredType(asn["type"])))
		quality.Organization = qualityFirst(qualityText(company["name"], 200), qualityText(asn["org"], 200))
		quality.ASN = qualityASN(asn["asn"])
		quality.IsProxy, quality.IsVPN, quality.IsTor, quality.IsAbuser = qualityFlag(input["is_proxy"]), qualityFlag(input["is_vpn"]), qualityFlag(input["is_tor"]), qualityFlag(input["is_abuser"])
	case "proxyCheck":
		if input["status"] == "denied" {
			return nil, qualitySourceError("rate_limited")
		}
		if input["status"] != "ok" && input["status"] != "warning" {
			return nil, qualitySourceError("failed")
		}
		entry, exists := input[expected]
		if !exists {
			return nil, qualitySourceError("ip_mismatch")
		}
		result := qualityObject(entry)
		network, detections := qualityObject(result["network"]), qualityObject(result["detections"])
		declared := ""
		switch network["type"] {
		case "Residential":
			declared = "residential"
		case "Business":
			declared = "business"
		}
		quality.Type = qualityPickType(qualityFlag(detections["hosting"]) || network["type"] == "Hosting", network["type"] == "Wireless", declared)
		quality.Organization, quality.ASN = qualityText(network["organisation"], 200), qualityASN(network["asn"])
		quality.IsProxy, quality.IsVPN, quality.IsTor = qualityFlag(detections["proxy"]), qualityFlag(detections["vpn"]), qualityFlag(detections["tor"])
	default:
		return nil, qualitySourceError("failed")
	}
	switch {
	case quality.IsTor || quality.IsAbuser:
		quality.Level = "risky"
	case quality.Type == "hosting":
		quality.Level = "normal"
	case quality.Type != "":
		quality.Level = "good"
	default:
		return nil, qualitySourceError("no_type")
	}
	return quality, nil
}

type ipQualityFetch func(context.Context, ipQualitySource) ([]byte, error)

type ipQualityAnswer struct {
	source   string
	quality  *IPQuality
	metadata *EgressResult
}

// lookupIPQuality 只返回辅助元信息。所有来源共享外部截止，成功后取消其余
// 分类请求；首波 IPQuery 同时承担地区查询，可在原预算内完成，避免重复下载。
func lookupIPQuality(ctx context.Context, expected string, options qualityLookupOptions, fetch ipQualityFetch) (*IPQuality, *EgressResult) {
	waves := make([][]ipQualitySource, 0, 4)
	seen := map[string]bool{}
	for _, wave := range options.waves {
		var sources []ipQualitySource
		for _, source := range wave {
			if len(seen) >= 6 || seen[source.name] || !knownQualitySource(source.name) || source.address == "" {
				continue
			}
			seen[source.name] = true
			sources = append(sources, source)
		}
		if len(sources) != 0 {
			waves = append(waves, sources)
		}
	}
	if len(waves) == 0 || ctx.Err() != nil {
		return nil, nil
	}
	qualityCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	answers := make(chan ipQualityAnswer, len(seen))
	var quality *IPQuality
	var metadata *EgressResult
	nextWave, inFlight := 0, 0
	ipQueryPending := false
	launch := func() {
		for _, source := range waves[nextWave] {
			inFlight++
			requestCtx := qualityCtx
			if source.name == "ipQuery" {
				ipQueryPending, requestCtx = true, ctx
			}
			go func(source ipQualitySource, requestCtx context.Context) {
				answer := ipQualityAnswer{source: source.name}
				if body, err := fetch(requestCtx, source); err == nil {
					answer.quality, _ = parseIPQuality(source.name, expected, body)
					if source.name == "ipQuery" {
						if info, parseErr := parseEgressMetadata(body, expected); parseErr == nil {
							answer.metadata = &info
						}
					}
				}
				// 缓冲区容纳全部有限来源；调用方先结束后也不会卡住发送协程。
				answers <- answer
			}(source, requestCtx)
		}
		nextWave++
	}
	hedge := options.hedge
	if hedge <= 0 {
		hedge = time.Second
	}
	timer := time.NewTimer(hedge)
	defer timer.Stop()
	launch()
	for {
		select {
		case <-ctx.Done():
			return quality, metadata
		case answer := <-answers:
			inFlight--
			if answer.source == "ipQuery" {
				ipQueryPending = false
				metadata = answer.metadata
			}
			if quality == nil && answer.quality != nil {
				quality = answer.quality
				cancel()
				timer.Stop()
			}
			if quality != nil {
				if !ipQueryPending {
					return quality, metadata
				}
				continue
			}
			if inFlight == 0 {
				if nextWave == len(waves) {
					return nil, metadata
				}
				launch()
				timer.Reset(hedge)
			}
		case <-timer.C:
			if quality == nil && nextWave < len(waves) {
				launch()
				if nextWave < len(waves) {
					timer.Reset(hedge)
				}
			}
		}
	}
}

func knownQualitySource(source string) bool {
	switch source {
	case "identMe", "ipApiCom", "ipQuery", "ipLocate", "ipApiIs", "proxyCheck":
		return true
	}
	return false
}

// 每次只在同一个已选代理中建立辅助连接，不触碰业务模式/分组/已建立连接。
func fetchIPQuality(ctx context.Context, source ipQualitySource, proxy C.Proxy) ([]byte, error) {
	metadata, err := metadataForURL(source.address)
	if err != nil {
		return nil, err
	}
	conn, err := dialProbe(ctx, proxy, metadata)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	response, err := requestThroughConn(ctx, conn, source.address, mhttp.MethodGet)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == 429 {
		return nil, qualitySourceError("rate_limited")
	}
	if response.StatusCode != 200 {
		return nil, qualitySourceError("failed")
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 64*1024+1))
	if err != nil || len(body) > 64*1024 {
		return nil, qualitySourceError("failed")
	}
	return body, nil
}
