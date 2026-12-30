package coreadapter

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

func stoppedDiagnosis(t *testing.T, e *Engine, opt nodeDiagnosisOptions) NodeDiagnosis {
	t.Helper()
	reply := featureCall(t, e, "core.nodeDiagnosis", opt)
	if !reply.OK {
		t.Fatal(reply.Error)
	}
	report := readProgress(t, e, opt.RequestID, func(r NodeDiagnosis) bool { return r.Status != "running" })
	if e.state != "stopped" || e.current != nil || e.mixedTCP != nil || len(e.offlineDiagnosisSlots) != 0 || len(e.previewCancels) != 0 {
		t.Fatal("离线诊断影响了实际运行状态，或未归还独立测试名额")
	}
	return report
}

func TestStoppedDiagnosisSilentUDPStopsAtEntry(t *testing.T) {
	socket := newPreviewQUICSocket(t)
	e := previewEngine(t)
	opt := nodeDiagnosisOptions{Config: fmt.Sprintf("proxies: [{name: Silent, type: hysteria2, server: 127.0.0.1, port: %d, password: fixture, skip-cert-verify: true}]\n", socket.LocalAddr().(*net.UDPAddr).Port),
		Name: "Silent", URL: "http://target.invalid/generate_204", Timeout: 250, RequestID: "stopped-silent"}
	r := stoppedDiagnosis(t, e, opt)
	failedEntry := slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool {
		return s.ID == "entry_connect" && s.Status == "error" && strings.Contains(s.Message, "未收到对端数据报") && s.ActualAddress == "" &&
			slices.ContainsFunc(s.ConnectionAttempts, func(attempt DiagnosisConnectionAttempt) bool {
				return attempt.Address == socket.LocalAddr().String() && attempt.Status == "failed" && strings.Contains(attempt.Error, "超时") && !attempt.FirstResponse &&
					attempt.WaitUS != nil && *attempt.WaitUS > 0 && attempt.DelayUS == nil && attempt.DelayMS == nil
			})
	})
	if r.Status != "error" || !failedEntry || slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool { return s.ID == "url_test" || s.ID == "node_tls" && s.Status == "ok" }) {
		t.Fatalf("%+v", r)
	}
}

func TestStoppedDiagnosisReportsDiscardedQUICCandidate(t *testing.T) {
	f := newPreviewQUICFixture(t, "hysteria2")
	silent, err := net.ListenPacket("udp6", net.JoinHostPort("::1", fmt.Sprint(f.socket.LocalAddr().(*net.UDPAddr).Port)))
	if err != nil {
		t.Skipf("无法创建同端口的 IPv6 回环候选：%v", err)
	}
	defer silent.Close()
	dns, _ := revisionDNS(t, []string{"127.0.0.1"}, []string{"::1"}, 0)
	config := strings.Replace(f.configuration(dns, "fixture-password"), "ip-version: ipv4-prefer", "ip-version: ipv6-prefer", 1)
	e := previewEngine(t)
	opt := nodeDiagnosisOptions{Config: config, Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 2500, RequestID: "stopped-quic-discarded"}
	report := stoppedDiagnosis(t, e, opt)
	if report.Status != "success" || !slices.ContainsFunc(report.Steps, func(step DiagnosisStep) bool {
		if step.ID != "entry_connect" || len(step.ConnectionAttempts) != 2 || step.ActualAddress != f.socket.LocalAddr().String() {
			return false
		}
		silentRow, selected := step.ConnectionAttempts[0], step.ConnectionAttempts[1]
		return silentRow.Address == silent.LocalAddr().String() && silentRow.Status == "discarded" && !silentRow.FirstResponse &&
			silentRow.WaitUS != nil && *silentRow.WaitUS > 0 && silentRow.DelayMS == nil && silentRow.DelayUS == nil &&
			selected.Address == step.ActualAddress && selected.Status == "selected" && selected.FirstResponse && selected.DelayMS != nil && selected.DelayUS != nil && selected.WaitUS == nil
	}) {
		t.Fatalf("QUIC 候选应分别显示选中、最先应答和未采用：%+v", report)
	}
}

func TestStartingCoreCancelsLivePreviewDiagnosis(t *testing.T) {
	socket := newPreviewQUICSocket(t)
	e := previewEngine(t)
	opt := nodeDiagnosisOptions{Config: fmt.Sprintf("proxies: [{name: Silent, type: hysteria2, server: 127.0.0.1, port: %d, password: fixture, skip-cert-verify: true}]\n", socket.LocalAddr().(*net.UDPAddr).Port),
		Name: "Silent", URL: "http://target.invalid/generate_204", Timeout: 30000, RequestID: "cancel-preview-diagnosis"}
	if start := featureCall(t, e, "core.nodeDiagnosis", opt); !start.OK {
		t.Fatal(start.Error)
	}
	if err := socket.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := socket.ReadFrom(make([]byte, 2048)); err != nil {
		t.Fatalf("真实 UDP 握手未开始：%v", err)
	}
	port := 0
	connected := featureCall(t, e, "core.start", StartOptions{Config: "rules: ['MATCH,DIRECT']", Port: &port})
	if !connected.OK {
		t.Fatal(connected.Error)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}") })
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); {
		reply := featureCall(t, e, "core.diagnosisProgress", map[string]string{"requestId": opt.RequestID})
		if !reply.OK {
			if reply.Error.Code != "STALE_OPERATION" {
				t.Fatal(reply.Error)
			}
			assertPreviewQUICPortsReleased(t, socket)
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("核心已启动，旧离线诊断仍未失效")
}

func TestStoppedDiagnosisUsesActualSOCKSFlow(t *testing.T) {
	e := previewEngine(t)
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
	cfg := previewConfig(upstream.Port, "entry.invalid") + "dns: {nameserver: ['" + dns + "'], proxy-server-nameserver: ['" + dns + "']}\n"
	report := stoppedDiagnosis(t, e, nodeDiagnosisOptions{Config: cfg, Name: "Local", URL: target.URL, Timeout: 1500, RequestID: "stopped-socks"})
	if report.Status != "success" || accepted.Load() != 1 ||
		!slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool {
			return s.ID == "entry_dns" && slices.Contains(s.Addresses, "127.0.0.1") && slices.Contains(s.Upstreams, "udp://"+dns)
		}) ||
		!slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_connect" && s.ActualAddress == upstream.String() }) ||
		!slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool { return s.ID == "url_test" && s.StatusCode == 204 }) {
		t.Fatalf("%+v", report)
	}
}

func TestStoppedDiagnosisQUICCandidatesAreIsolated(t *testing.T) {
	probe, err := net.ListenPacket("udp6", "[::1]:0")
	if err != nil {
		t.Skip("本机没有 IPv6 回环")
	}
	probe.Close()
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			// 首选 IPv4 不提供 QUIC，从实际 IPv6 服务完成握手、鉴权和目标请求。
			f := newPreviewQUICFixtureOn(t, kind, "udp6")
			dns, _ := revisionDNS(t, []string{"127.0.0.2"}, []string{"::1"}, 0)
			e := previewEngine(t)
			opt := nodeDiagnosisOptions{Config: f.configuration(dns, "fixture-password"), Name: "QUIC", URL: "http://target.invalid/generate_204", Timeout: 2500, RequestID: "stopped-" + kind}
			r := stoppedDiagnosis(t, e, opt)
			// Linux 的 UDP 拒绝错误可能写出本机出站源地址。只检查结构化入口，
			// 不能把系统错误里的源地址误当成被拨号或选定的节点。
			wrongEntry := slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool {
				return slices.Contains(s.Addresses, "127.0.0.1") ||
					strings.HasPrefix(s.ActualAddress, "127.0.0.1:") || strings.HasPrefix(s.ObservedAddress, "127.0.0.1:") ||
					slices.ContainsFunc(s.Events, func(e DiagnosisEvent) bool { return strings.HasPrefix(e.Address, "127.0.0.1:") })
			})
			hasTLSPeer := func(report NodeDiagnosis, status string) bool {
				return slices.ContainsFunc(report.Steps, func(step DiagnosisStep) bool {
					return step.ID == "node_tls" && step.Status == status && step.HandshakeAddress != nil && *step.HandshakeAddress == f.socket.LocalAddr().String()
				})
			}
			if r.Status != "success" || f.requests.Load() != 1 || wrongEntry || !hasTLSPeer(r, "ok") ||
				!slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool {
					return s.ID == "entry_dns" && slices.Contains(s.Addresses, "127.0.0.2") && slices.Contains(s.Addresses, "::1") && slices.Contains(s.Upstreams, "udp://"+dns)
				}) ||
				!slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool {
					if s.ID != "entry_connect" || s.Status != "ok" || s.ActualAddress != f.socket.LocalAddr().String() {
						return false
					}
					first := slices.ContainsFunc(s.Events, func(e DiagnosisEvent) bool {
						return strings.HasPrefix(e.Address, "127.0.0.2:") && e.Status == "running"
					})
					winner := slices.ContainsFunc(s.Events, func(e DiagnosisEvent) bool { return e.Address == s.ActualAddress && e.Message == previewUDPReply })
					return first && winner
				}) || !slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool { return s.ID == "url_test" && s.StatusCode == 204 }) {
				b, _ := json.Marshal(r)
				t.Fatal(string(b))
			}
			assertPreviewQUICPortsReleased(t, f.socket)

			// 证书指纹不匹配时诊断应失败，且不应记录最终选定的对端地址。
			opt.Config = strings.Replace(f.configuration(dns, "fixture-password"), f.pin, strings.Repeat("0", 64), 1)
			opt.RequestID += "-bad-pin"
			failed := stoppedDiagnosis(t, e, opt)
			if failed.Status != "error" || !hasTLSPeer(failed, "error") || slices.ContainsFunc(failed.Steps, func(s DiagnosisStep) bool { return s.ActualAddress != "" || s.StatusCode != 0 }) || f.requests.Load() != 1 {
				t.Fatalf("%+v", failed)
			}
			assertPreviewQUICPortsReleased(t, f.socket)
		})
	}
}
