package coreadapter

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestEgressMetadataMatchesIPAndDoesNotInventQuality(t *testing.T) {
	body := []byte(`{"ip":"8.8.4.4","isp":{"org":"Example Network","isp":"Other ISP"},"location":{"country_code":"SG","country":"Singapore","state":"Central","city":"Singapore"},"risk":{"is_datacenter":true,"is_mobile":false,"risk_score":0}}`)
	value, err := parseEgressMetadata(body, "8.8.4.4")
	if err != nil || value.Organization != "Example Network" || value.IPType != "hosting" || value.RiskScore == nil || *value.RiskScore != 0 || value.MetadataSource != "ipquery" {
		t.Fatalf("真实字段未保留：%+v %v", value, err)
	}
	for _, raw := range []string{`{"ip":"8.8.4.4"}`, `{"ip":"8.8.4.4","risk":{"risk_score":null}}`, `{"ip":"8.8.4.4","risk":{"risk_score":-1}}`, `{"ip":"8.8.4.4","risk":{"risk_score":101}}`, `{"ip":"8.8.4.4","risk":{"risk_score":"0"}}`} {
		value, err := parseEgressMetadata([]byte(raw), "8.8.4.4")
		if err != nil || value.RiskScore != nil {
			t.Fatalf("缺失/坏分值不能变成质量优：%+v %v", value, err)
		}
	}
	for _, raw := range []string{`{"ip":"1.1.1.1"}`, `{"ip":"127.0.0.1"}`, `{"ip":"10.0.0.1"}`, `{"ip":true}`, `not json`} {
		if _, err := parseEgressMetadata([]byte(raw), "8.8.4.4"); err == nil {
			t.Fatalf("接受了无效或其他IP的信息：%s", raw)
		}
	}
	value, err = parseEgressMetadata([]byte(`{"ip":"8.8.4.4","isp":{"org":"bad\ntext","isp":"Fallback ISP"},"risk":{"is_mobile":true,"risk_score":42}}`), "8.8.4.4")
	if err != nil || value.Organization != "Fallback ISP" || value.IPType != "mobile" || value.RiskScore == nil || *value.RiskScore != 42 {
		t.Fatalf("组织清洗/实际移动字段不正确：%+v %v", value, err)
	}
}

func TestEgressMetadataCountryConflictDoesNotInventLocation(t *testing.T) {
	result := EgressResult{IP: "8.8.4.4", CountryCode: "HK", Status: "ok"}
	metadata := EgressResult{CountryCode: "SG", Country: "Singapore", City: "Singapore", Organization: "Example", MetadataSource: "ipquery"}
	copyEgressMetadata(&result, metadata)
	if result.CountryCode != "HK" || result.Country != "" || result.City != "" || result.Organization != "Example" {
		t.Fatalf("混用了冲突地区：%+v", result)
	}
}

func TestEgressMetadataActualRouteAndFailuresPreserveActiveConnections(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']", upstream.Port))
	echo := connectSocks(t, startEcho(t), e.port)
	defer echo.Close()
	generation, mode, pick := e.generation, e.mode, currentSelections()["Pick"]
	for _, variant := range []string{"valid", "wrong-ip", "rate-limit", "bad-json", "oversize", "cancel"} {
		t.Run(variant, func(t *testing.T) {
			var calls atomic.Int32
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path != "/8.8.4.4" || r.URL.Query().Get("format") != "json" {
					t.Errorf("没有按指定出口查询：%s", r.URL)
				}
				switch variant {
				case "rate-limit":
					w.WriteHeader(http.StatusTooManyRequests)
				case "wrong-ip":
					io.WriteString(w, `{"ip":"1.1.1.1","isp":{"org":"Wrong"}}`)
				case "bad-json":
					io.WriteString(w, `not JSON`)
				case "oversize":
					io.WriteString(w, strings.Repeat("x", 64*1024+1))
				default:
					io.WriteString(w, `{"ip":"8.8.4.4","isp":{"org":"Example"},"risk":{"risk_score":12}}`)
				}
			}))
			defer target.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if variant == "cancel" {
				cancel()
			}
			value := EgressResult{IP: "8.8.4.4", Status: "ok", Mode: "rule", Kind: "proxy"}
			before := accepted.Load()
			lookupEgressMetadata(ctx, &value, target.URL+"/")
			if value.Status != "ok" || value.IP != "8.8.4.4" || value.Error != "" {
				t.Fatalf("辅助查询破坏有效出口：%+v", value)
			}
			if variant == "valid" {
				if value.Organization != "Example" || value.RiskScore == nil || *value.RiskScore != 12 || calls.Load() != 1 || accepted.Load() <= before {
					t.Fatalf("辅助查询未走真实规则：%+v %d", value, calls.Load())
				}
			} else if value.Organization != "" || value.RiskScore != nil {
				t.Fatalf("失败留下了假信息：%+v", value)
			}
			if e.generation != generation || e.mode != mode || currentSelections()["Pick"] != pick {
				t.Fatal("辅助查询改变了活动核心")
			}
			if _, err := echo.Write([]byte("alive")); err != nil {
				t.Fatal(err)
			}
			body := make([]byte, 5)
			if _, err := io.ReadFull(echo, body); err != nil || string(body) != "alive" {
				t.Fatalf("已有连接中断：%q %v", body, err)
			}
		})
	}
}
