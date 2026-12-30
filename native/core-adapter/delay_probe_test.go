package coreadapter

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestProbeDelayUsesFreshAnyTLSSessionAndRecordsOnce(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "single-entry.invalid"} {
		t.Run(host, func(t *testing.T) {
			pin, port, accepted := diagnosisAnyTLSFixture(t)
			e := featureEngine(t, fmt.Sprintf("hosts: {single-entry.invalid: 127.0.0.1}\nproxies: [{name: One, type: anytls, server: %s, port: %d, password: fixture-password, sni: example.com, tfo: true, fingerprint: '%s'}]\nrules: ['MATCH,DIRECT']", host, port, pin))
			const url = "http://target.invalid/generate_204"
			for range 2 {
				if reply := featureCall(t, e, "core.delay", map[string]any{"name": "One", "url": url, "timeout": 2000}); !reply.OK {
					t.Fatal(reply.Error)
				}
			}
			if report := currentRPCDiagnosis(t, e, "One", url); report.Status != "success" {
				t.Fatalf("相同入口诊断失败：%+v", report)
			}
			proxy := allProxies()["One"]
			if accepted.Load() != 3 || len(proxy.DelayHistory()) != 2 || !proxy.AliveForTestUrl(url) {
				t.Fatalf("检查会话独立性和健康历史失败：%d %+v", accepted.Load(), proxy.DelayHistory())
			}
		})
	}
}

func TestProbeDelayFreshQUICSessions(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			f := newPreviewQUICFixtureOn(t, kind, "udp4")
			dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
			config := strings.Replace(f.configuration(dns, "fixture-password"), "dns: {", "dns: {enable: true, ", 1)
			e := featureEngine(t, config)
			for range 2 {
				reply := featureCall(t, e, "core.delay", map[string]any{"name": "QUIC", "url": "http://target.invalid/generate_204", "timeout": 2500})
				if !reply.OK {
					t.Fatal(reply.Error)
				}
				assertPreviewQUICPortsReleased(t, f.socket)
			}
		})
	}
}

// 第一次 HEAD 成功后，第二次在同一个 TCP 流上静默。预览和运行状态都必须保留首次耗时。
func TestProbeDelayPreservesFirstHead(t *testing.T) {
	for _, online := range []bool{false, true} {
		t.Run(fmt.Sprint("online=", online), func(t *testing.T) {
			socks := startGlobalSocksFixture(t)
			var requests atomic.Int32
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if requests.Add(1) == 1 {
					w.WriteHeader(204)
					return
				}
				select {
				case <-r.Context().Done():
				case <-time.After(2 * time.Second):
				}
			}))
			defer target.Close()
			config := fmt.Sprintf("unified-delay: true\nproxies: [{name: Probe, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", socks.port)
			method := "core.previewDelay"
			req := map[string]any{"name": "Probe", "url": target.URL, "timeout": 350}
			var e *Engine
			if online {
				method = "core.delay"
				e = featureEngine(t, config)
			} else {
				e = previewEngine(t)
				req["config"] = config
			}
			reply := featureCall(t, e, method, req)
			if !reply.OK {
				t.Fatal(reply.Error)
			}
			delay := reply.Data.(map[string]any)["delay"].(float64)
			if delay <= 0 || delay > 250 || requests.Load() != 2 {
				t.Fatalf("结果应来自第一次 HTTP 请求：%v ms, %d 次", delay, requests.Load())
			}
			if failed := featureCall(t, e, method, req); failed.OK || failed.Error.Code != "DELAY_TIMEOUT" {
				t.Fatalf("第一次请求没有响应也必须正确报超时：%+v", failed)
			}
		})
	}
}
