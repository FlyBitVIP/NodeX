package coreadapter

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

)

func TestIPQualityClassifiesByTypeAndFlags(t *testing.T) {
	for _, test := range []struct{ source, body, kind, level string }{
		{"identMe", `{"ip":"8.8.4.4","type":"isp","aso":"Example","asn":64500}`, "residential", "good"},
		{"ipApiCom", `{"status":"success","query":"8.8.4.4","hosting":true,"proxy":true,"as":"AS64500 Example"}`, "hosting", "normal"},
		{"ipQuery", `{"ip":"8.8.4.4","isp":{"org":"Example","asn":"AS64500"},"risk":{"is_datacenter":true,"is_proxy":true,"is_vpn":true,"risk_score":0}}`, "hosting", "normal"},
		{"ipQuery", `{"ip":"8.8.4.4","risk":{"is_mobile":true,"risk_score":99}}`, "mobile", "good"},
		{"ipLocate", `{"ip":"8.8.4.4","company":{"type":"business","name":"Example"},"privacy":{"is_vpn":true}}`, "business", "good"},
		{"ipApiIs", `{"ip":"8.8.4.4","company":{"type":"hosting"},"is_abuser":true}`, "hosting", "risky"},
		{"proxyCheck", `{"status":"ok","8.8.4.4":{"network":{"type":"Residential","organisation":"Example","asn":"AS64500"},"detections":{"tor":true}}}`, "residential", "risky"},
		{"ipQuery", `{"ip":"8.8.4.4","risk":{"is_tor":true}}`, "", "risky"},
	} {
		t.Run(test.source+"_"+test.kind+"_"+test.level, func(t *testing.T) {
			quality, err := parseIPQuality(test.source, "8.8.4.4", []byte(test.body))
			if err != nil || quality == nil || quality.IP != "8.8.4.4" || quality.Type != test.kind || quality.Level != test.level || quality.Source != test.source {
				t.Fatalf("分类不符合明确类型/标记：%+v %v", quality, err)
			}
		})
	}
}

func TestIPQualityRejectsMissingTypeAndUnboundIP(t *testing.T) {
	for _, test := range []struct{ source, body string }{
		{"identMe", `{"ip":"1.1.1.1","type":"isp"}`},
		{"identMe", `{"type":"isp"}`},
		{"ipApiCom", `{"query":"1.1.1.1","status":"success","hosting":true}`},
		{"ipQuery", `{"ip":"1.1.1.1","risk":{"is_datacenter":true}}`},
		{"ipLocate", `{"ip":"1.1.1.1","company":{"type":"business"}}`},
		{"ipApiIs", `{"ip":"1.1.1.1","company":{"type":"business"}}`},
		{"proxyCheck", `{"status":"ok","1.1.1.1":{"network":{"type":"Residential"}}}`},
		{"ipQuery", `{"ip":"8.8.4.4","risk":{"risk_score":0,"is_datacenter":false,"is_mobile":false}}`},
		{"ipApiCom", `{"query":"8.8.4.4","status":"success","hosting":false,"mobile":false,"proxy":true}`},
		{"ipQuery", `{"ip":"8.8.4.4","risk":{"is_datacenter":"true","is_tor":1}}`},
		{"identMe", `{"ip":"8.8.4.4","type":"isp"} {}`},
	} {
		if quality, err := parseIPQuality(test.source, "8.8.4.4", []byte(test.body)); err == nil || quality != nil {
			t.Fatalf("接受了未知类型或其他 IP 的数据：%s %s %+v", test.source, test.body, quality)
		}
	}
	if _, err := parseIPQuality("proxyCheck", "8.8.4.4", []byte(`{"status":"denied"}`)); err != qualitySourceError("rate_limited") {
		t.Fatalf("未识别来源限额：%v", err)
	}
}

func TestIPQualityFirstWaveCancelsOthersAndSharesIPQueryMetadata(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	options := defaultQualityLookupOptions("8.8.4.4", "https://example.invalid/")
	var calls, canceled atomic.Int32
	othersCanceled := make(chan struct{})
	var firstWave sync.WaitGroup
	firstWave.Add(3)
	quality, metadata := lookupIPQuality(ctx, "8.8.4.4", options, func(ctx context.Context, source ipQualitySource) ([]byte, error) {
		calls.Add(1)
		firstWave.Done()
		firstWave.Wait()
		switch source.name {
		case "identMe":
			return []byte(`{"ip":"8.8.4.4","type":"business","aso":"Ident Organization"}`), nil
		case "ipQuery":
			// 分类先成功后，IPQuery 可完成同一请求中的地理信息，且不得被重复下载。
			<-othersCanceled
			return []byte(`{"ip":"8.8.4.4","isp":{"org":"Geo Organization"},"location":{"country_code":"SG","city":"Singapore"},"risk":{"is_datacenter":true}}`), nil
		default:
			<-ctx.Done()
			canceled.Add(1)
			close(othersCanceled)
			return nil, ctx.Err()
		}
	})
	if quality == nil || quality.Source != "identMe" || quality.Level != "good" || metadata == nil || metadata.City != "Singapore" || calls.Load() != 3 {
		t.Fatalf("首波/共用元信息结果异常：%+v %+v %d", quality, metadata, calls.Load())
	}
	deadline := time.Now().Add(time.Second)
	for canceled.Load() != 1 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if canceled.Load() != 1 {
		t.Fatal("胜出后未取消其他分类请求")
	}
}

func TestIPQualityAdvancesFallbackAndRespectsParentDeadline(t *testing.T) {
	t.Run("首波全失败立即请求后备且不再请求更低配额来源", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var calls atomic.Int32
		quality, _ := lookupIPQuality(ctx, "8.8.4.4", defaultQualityLookupOptions("8.8.4.4", "https://example.invalid/"), func(_ context.Context, source ipQualitySource) ([]byte, error) {
			calls.Add(1)
			if source.name == "ipLocate" {
				return []byte(`{"ip":"8.8.4.4","company":{"type":"business"}}`), nil
			}
			return nil, qualitySourceError("rate_limited")
		})
		if quality == nil || quality.Source != "ipLocate" || calls.Load() != 4 {
			t.Fatalf("后备顺序/限额失败处理错误：%+v %d", quality, calls.Load())
		}
	})
	t.Run("慢首波按时间启动后备并取消旧请求", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		options := qualityLookupOptions{hedge: 5 * time.Millisecond, waves: [][]ipQualitySource{{{"identMe", "first"}}, {{"ipApiIs", "fallback"}}}}
		quality, _ := lookupIPQuality(ctx, "8.8.4.4", options, func(ctx context.Context, source ipQualitySource) ([]byte, error) {
			if source.name == "ipApiIs" {
				return []byte(`{"ip":"8.8.4.4","is_mobile":true}`), nil
			}
			<-ctx.Done()
			return nil, ctx.Err()
		})
		if quality == nil || quality.Source != "ipApiIs" {
			t.Fatalf("后备未在首波挂起时启动：%+v", quality)
		}
	})
	t.Run("父截止已到仍保留已成功分类", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		options := qualityLookupOptions{waves: [][]ipQualitySource{{{"identMe", "first"}, {"ipQuery", "geo"}}}}
		started := time.Now()
		quality, metadata := lookupIPQuality(ctx, "8.8.4.4", options, func(ctx context.Context, source ipQualitySource) ([]byte, error) {
			if source.name == "identMe" {
				return []byte(`{"ip":"8.8.4.4","type":"hosting"}`), nil
			}
			<-ctx.Done()
			return nil, ctx.Err()
		})
		if quality == nil || quality.Level != "normal" || metadata != nil || time.Since(started) > 300*time.Millisecond {
			t.Fatalf("辅助超时清除了已成功结果或延长预算：%+v %+v", quality, metadata)
		}
	})
}

func TestIPQualityBoundedSourcesAndCanceledParent(t *testing.T) {
	options := defaultQualityLookupOptions("8.8.4.4", "https://example.invalid/")
	options.waves = append(options.waves, options.waves...)
	options.waves[0] = append(options.waves[0], ipQualitySource{"unknown", "ignored"})
	var calls atomic.Int32
	quality, metadata := lookupIPQuality(context.Background(), "8.8.4.4", options, func(context.Context, ipQualitySource) ([]byte, error) {
		calls.Add(1)
		return nil, qualitySourceError("failed")
	})
	if quality != nil || metadata != nil || calls.Load() != 6 {
		t.Fatalf("来源去重/上限异常：%+v %+v %d", quality, metadata, calls.Load())
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	lookupIPQuality(ctx, "8.8.4.4", options, func(context.Context, ipQualitySource) ([]byte, error) {
		t.Fatal("取消后不应发起请求")
		return nil, nil
	})
}

func TestIPQualityHTTPFailuresPreservePrimaryIPAndActiveConnections(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']", upstream.Port))
	// 已有业务连接通过实际核心监听建立，质量查询不能触碰它或选择状态。
	echo := connectSocks(t, startEcho(t), e.port)
	defer echo.Close()
	proxy := allProxies()["Pick"]
	generation, mode, pick := e.generation, e.mode, currentSelections()["Pick"]
	for _, status := range []int{200, 429, 500} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var calls atomic.Int32
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(status)
				_, _ = io.WriteString(w, `{"ip":"8.8.4.4","risk":{"is_datacenter":true,"risk_score":0}}`)
			}))
			defer target.Close()
			value := EgressResult{IP: "8.8.4.4", Status: "ok", Mode: "rule", Kind: "proxy"}
			before := accepted.Load()
			lookupEgressMetadataThroughProxyWithQuality(context.Background(), &value, proxy, ipQueryQualityOptions(value.IP, target.URL+"/"))
			if calls.Load() != 1 || accepted.Load() <= before || value.IP != "8.8.4.4" || value.Status != "ok" || value.Error != "" {
				t.Fatalf("同代理查询失败或破坏主结果：%+v %d", value, calls.Load())
			}
			if status == 200 && (value.Quality == nil || value.Quality.Level != "normal") || status != 200 && value.Quality != nil {
				t.Fatalf("辅助状态处理错误：%+v", value)
			}
		})
	}
	if e.generation != generation || e.mode != mode || currentSelections()["Pick"] != pick {
		t.Fatal("质量查询改变了核心代次、模式或分组选择")
	}
	if _, err := echo.Write([]byte("alive")); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, 5)
	if _, err := io.ReadFull(echo, body); err != nil || string(body) != "alive" {
		t.Fatalf("质量查询破坏已有转发连接：%q %v", body, err)
	}
	oversized := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, strings.Repeat("x", 64*1024+1)) }))
	defer oversized.Close()
	if _, err := fetchIPQuality(context.Background(), ipQualitySource{"ipQuery", oversized.URL}, proxy); err == nil {
		t.Fatal("未限制来源响应大小")
	}
}
