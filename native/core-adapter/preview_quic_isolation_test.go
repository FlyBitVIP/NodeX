package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPreviewQUICDestinationGuardAndConcurrentCloseReleaseRealSocket(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	target := netip.MustParseAddrPort("127.0.0.1:44000")
	d := &previewDialer{ctx: ctx, quicTarget: target, connections: map[*previewConn]struct{}{}}
	if _, err := d.ListenPacket(ctx, "udp", "", netip.MustParseAddrPort("127.0.0.2:44000")); err == nil {
		t.Fatal("不同入口越过私有QUIC目的地检查")
	}
	if _, err := d.ListenPacket(ctx, "udp", "", netip.MustParseAddrPort("127.0.0.1:44001")); err == nil {
		t.Fatal("不同UDP端口越过目的地检查")
	}
	if _, err := d.ListenPacket(ctx, "udp", "127.0.0.1:9999", target); err == nil {
		t.Fatal("独立测速允许开放额外入站服务")
	}
	pc, err := d.ListenPacket(ctx, "udp", "", target)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.WriteTo([]byte{1}, net.UDPAddrFromAddrPort(netip.MustParseAddrPort("127.0.0.2:44000"))); err == nil {
		t.Fatal("独立测速允许向其他对端写入数据报")
	}
	address := pc.LocalAddr().String()
	var workers sync.WaitGroup
	for i := 0; i < 16; i++ {
		workers.Add(1)
		go func() { defer workers.Done(); d.close(); _ = pc.Close() }()
	}
	workers.Wait()
	bound, err := net.ListenPacket("udp4", address)
	if err != nil {
		t.Fatalf("并发关闭后系统端口没有回收：%s %v", address, err)
	}
	bound.Close()
	if _, err := d.ListenPacket(ctx, "udp", "", target); err == nil {
		t.Fatal("关闭的探测仍能创建UDP socket")
	}
	plain := &previewDialer{ctx: ctx}
	if _, err := plain.ListenPacket(ctx, "udp", "", target); err == nil {
		t.Fatal("TCP独立拨号器被意外开放UDP能力")
	}
}

func TestNormalQUICForwardingStillUsesOriginalRouteAndStatistics(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			fixture := newPreviewQUICFixture(t, kind)
			dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
			configuration := strings.Replace(fixture.configuration(dns, "fixture-password"), "rules: ['MATCH,DIRECT']", "rules: ['DOMAIN,target.invalid,QUIC','MATCH,DIRECT']", 1)
			e := featureEngine(t, configuration)
			connection := connectSocks(t, startEcho(t), e.port)
			defer connection.Close()
			assertEcho(t, connection, "before-online-quic")
			before := e.snapshotLocked()
			proxy, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", e.port))
			transport := &http.Transport{Proxy: http.ProxyURL(proxy), DisableKeepAlives: true}
			defer transport.CloseIdleConnections()
			request, _ := http.NewRequest(http.MethodHead, "http://target.invalid/generate_204", nil)
			response, err := (&http.Client{Transport: transport, Timeout: 1500 * time.Millisecond}).Do(request)
			if err != nil {
				t.Fatal(err)
			}
			response.Body.Close()
			if response.StatusCode != 204 || fixture.requests.Load() != 1 || len(fixture.socket.addresses()) == 0 {
				t.Fatal("普通线上QUIC没有经过原Mihomo规则/协议路径")
			}
			after := e.snapshotLocked()
			if after.UploadTotal <= before.UploadTotal || after.DownloadTotal <= before.DownloadTotal || after.Generation != before.Generation || e.state != "running" {
				t.Fatal("普通QUIC流量没有计入原有统计或改变了实例")
			}
			history := len(allProxies()["QUIC"].DelayHistory())
			reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 1000})
			if reply.OK || reply.Error.Code != "PREVIEW_NOT_STOPPED" || len(allProxies()["QUIC"].DelayHistory()) != history {
				t.Fatal("运行时误执行独立QUIC测速或改动健康历史")
			}
			assertEcho(t, connection, "after-online-quic")
		})
	}
}

func TestPreviewQUICMultiAddressTriesAllSilentCandidatesWithinBudget(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			fixture := newPreviewQUICFixture(t, kind)
			blackhole := newPreviewQUICSocketOn(t, "udp4", "0.0.0.0:0")
			go func() {
				buffer := make([]byte, 2048)
				for {
					if _, _, err := blackhole.ReadFrom(buffer); err != nil {
						return
					}
				}
			}()
			dns, _ := revisionDNS(t, []string{"127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4"}, nil, 0)
			configuration := strings.Replace(fixture.configuration(dns, "fixture-password"), fmt.Sprintf("port: %d", fixture.socket.LocalAddr().(*net.UDPAddr).Port), fmt.Sprintf("port: %d", blackhole.LocalAddr().(*net.UDPAddr).Port), 1)
			e := previewEngine(t)
			started := time.Now()
			reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 700})
			if reply.OK || reply.Error.Code != "DELAY_TIMEOUT" || time.Since(started) > 2*time.Second {
				t.Fatalf("QUIC多候选没有遵守同一总预算：%+v", reply)
			}
			if count := len(blackhole.addresses()); count != 4 {
				t.Fatalf("并非四个候选都在预算内发出了 UDP 包：%d", count)
			}
			assertPreviewQUICPortsReleased(t, blackhole)
		})
	}
}

// 前两个 UDP 入口收包后保持静默，第三个提供 Hysteria2 或 TUIC 服务。
// 每个场景使用独立内核，目标服务应只收到一次 HTTP 请求。
func TestQUICFallsBackPastTwoSilentEntrypoints(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		for _, mode := range []string{"mixed", "online-delay", "offline-delay", "offline-diagnosis"} {
			t.Run(kind+"/"+mode, func(t *testing.T) {
				fixture := newPreviewQUICFixture(t, kind)
				port := fixture.socket.LocalAddr().(*net.UDPAddr).Port
				var silent []*previewQUICPeerSocket
				arrivals := make(chan struct{}, 2)
				for _, ip := range []string{"127.0.0.2", "127.0.0.3"} {
					s := newPreviewQUICSocketOn(t, "udp4", net.JoinHostPort(ip, fmt.Sprint(port)))
					silent = append(silent, s)
					go func() {
						buffer := make([]byte, 2048)
						for first := true; ; first = false {
							if _, _, err := s.ReadFrom(buffer); err != nil {
								return
							}
							if first {
								arrivals <- struct{}{}
							}
						}
					}()
				}
				// Linux 回环握手可能先于其他协程完成，导致其他候选在发包前被取消。
				// 运行中的内核最多等待两个静默端的首包通知 200 毫秒后再应答，
				// 为并发候选的首次发包留出时间。
				if !strings.HasPrefix(mode, "offline-") {
					fixture.socket.mu.Lock()
					fixture.socket.beforeFirstPacket = func() {
						deadline := time.NewTimer(200 * time.Millisecond)
						defer deadline.Stop()
						for range silent {
							select {
							case <-deadline.C:
								return
							case <-arrivals:
							}
						}
					}
					fixture.socket.mu.Unlock()
				}
				dns, queries := revisionDNS(t, []string{"127.0.0.2", "127.0.0.3", "127.0.0.1"}, nil, 0)
				config := "tcp-concurrent: true\nunified-delay: false\n" + strings.Replace(fixture.configuration(dns, "fixture-password"), "MATCH,DIRECT", "MATCH,QUIC", 1)
				const target = "http://target.invalid/generate_204"
				if strings.HasPrefix(mode, "offline-") {
					e := previewEngine(t)
					if mode == "offline-delay" {
						if reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Name: "QUIC", Config: config, URL: target, Timeout: 2400}); !reply.OK {
							t.Fatal(reply.Error)
						}
					} else {
						report := stoppedDiagnosis(t, e, nodeDiagnosisOptions{Name: "QUIC", Config: config, URL: target, RequestID: "silent-udp", Timeout: 2400})
						if report.Status != "success" || len(report.Steps) < 2 || report.Steps[1].ActualAddress != fixture.socket.LocalAddr().String() {
							t.Fatal(report)
						}
					}
				} else {
					e := featureEngine(t, config)
					if mode == "online-delay" {
						if reply := featureCall(t, e, "core.delay", map[string]any{"name": "QUIC", "url": target, "timeout": 2400}); !reply.OK {
							t.Fatal(reply.Error)
						}
					} else {
						proxyURL, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", e.port))
						client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL), DisableKeepAlives: true}, Timeout: 2400 * time.Millisecond}
						response, err := client.Head(target)
						if err != nil {
							t.Fatal(err)
						}
						_ = response.Body.Close()
						if response.StatusCode != 204 {
							t.Fatal(response.Status)
						}
					}
				}
				// 线上的竞速协程可在赢家返回的同一时刻才送出首包，给 UDP 观察者短暂的调度时间。
				for _, s := range silent {
					select {
					case <-s.packet:
					case <-time.After(time.Second):
						t.Fatalf("静默入口 %s 未实际收到 QUIC 握手", s.LocalAddr())
					}
				}
				if queries.Load() == 0 || fixture.requests.Load() != 1 || fixture.badRequests.Load() != 0 {
					t.Fatalf("DNS=%d，成功 HTTP=%d，意外 HTTP=%d", queries.Load(), fixture.requests.Load(), fixture.badRequests.Load())
				}
				t.Logf("两个静默入口都收到了 UDP 包，%s 完成 %s 握手并收到 HEAD", fixture.socket.LocalAddr(), kind)
			})
		}
	}
}
