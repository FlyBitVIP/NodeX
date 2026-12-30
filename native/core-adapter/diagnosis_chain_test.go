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
)

// 通过 QUIC 入口执行 SOCKS5 协商。策略组首项不可用时，停核诊断应使用已选成员。
func TestDiagnosisChainPreviewQUICEntry(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			f := newPreviewQUICFixtureOn(t, kind, "udp4")
			dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
			const target = "http://target.invalid/generate_204"
			config := strings.Replace(f.configuration(dns, "fixture-password"), "proxies: [",
				"proxy-groups: [{name: Front, type: select, proxies: [Unused, QUIC]}]\nproxies: [{name: Unused, type: socks5, server: 127.0.0.1, port: 9}, {name: End, type: socks5, server: private-exit.invalid, port: 1080, dialer-proxy: Front}, ", 1)
			e := previewEngine(t)
			picks := map[string]string{"Front": "QUIC"}
			report := stoppedDiagnosis(t, e, nodeDiagnosisOptions{Config: config, Name: "End", RequestID: "quic-chain", URL: target, Timeout: 2500, ChainSelections: picks})
			if report.Status != "success" || !strings.HasSuffix(report.Type, " -> Socks5") || !slices.ContainsFunc(report.Steps, func(step DiagnosisStep) bool { return step.ID == "chain" && step.Status == "ok" }) {
				t.Fatalf("QUIC 链式诊断缺失：%+v", report)
			}
			request := previewDelayOptions{Config: config, Name: "End", URL: target, Timeout: 2500, ChainSelections: picks}
			if reply := featureCall(t, e, "core.previewDelay", request); !reply.OK {
				t.Fatal(reply.Error)
			}
			request.ChainSelections = map[string]string{"Front": "End"}
			if reply := featureCall(t, e, "core.previewDelay", request); reply.OK {
				t.Fatal("接受了组外成员")
			}
			if f.viaSocks.Load() != 2 || f.requests.Load() != 2 {
				t.Fatalf("缺少入口或出口：%d %d", f.viaSocks.Load(), f.requests.Load())
			}
			assertPreviewQUICPortsReleased(t, f.socket)
		})
	}
}

// 出口接受 TCP 后立即断开，不能把出口协议失败误报成物理入口 TCP 失败。
func TestDiagnosisChainAttributesFailureToSecondHop(t *testing.T) {
	for _, online := range []bool{false, true} {
		t.Run(fmt.Sprint("online=", online), func(t *testing.T) {
			entry := startMappedSocksFixture(t, map[string]string{"private-exit.invalid": "127.0.0.1"})
			exit := startGlobalSocksFixture(t)
			exit.fail.Store(true)
			const target = "http://target.invalid/generate_204"
			front := fmt.Sprintf("proxies:\n  - {name: Front, type: socks5, server: 127.0.0.1, port: %d}\n", entry.port)
			var report NodeDiagnosis
			if online {
				config := front + fmt.Sprintf("  - {name: End, type: socks5, server: private-exit.invalid, port: %d, dialer-proxy: Front}\nrules: ['MATCH,DIRECT']\n", exit.port)
				report = currentRPCDiagnosis(t, featureEngine(t, config), "End", target)
			} else {
				// inline 集合的拨号选项必须覆盖节点自身的前置设置。
				config := front + fmt.Sprintf("proxy-providers:\n  Set:\n    type: inline\n    dialer-proxy: Front\n    payload: [{name: End, type: socks5, server: private-exit.invalid, port: %d, dialer-proxy: Missing}]\n", exit.port)
				report = stoppedDiagnosis(t, previewEngine(t), nodeDiagnosisOptions{Config: config, Name: "End", URL: target, Timeout: 2500, RequestID: "chain-failure"})
			}
			if report.Status != "error" || entry.count(exit.port) != 1 ||
				!slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_connect" && s.Status == "ok" }) ||
				!slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool {
					return s.ID == "chain" && s.Status == "error" && strings.Contains(s.Message, "第 2 跳")
				}) {
				t.Fatalf("错误没有正确定位到出口：%+v", report)
			}
		})
	}
}

// 只有前置代理可解析出口域名，HTTP 204 表示请求经过了该入口。
func TestDiagnosisChainUsesPhysicalEntryAndRemoteDNS(t *testing.T) {
	for _, online := range []bool{false, true} {
		t.Run(fmt.Sprint("online=", online), func(t *testing.T) {
			entry := startMappedSocksFixture(t, map[string]string{"private-exit.invalid": "127.0.0.1"})
			exit := startGlobalSocksFixture(t)
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
			defer target.Close()
			port := target.Listener.Addr().(*net.TCPAddr).Port
			parent, group := "Front", ""
			if online {
				parent, group = "Pick", "proxy-groups: [{name: Pick, type: select, proxies: [Front]}]\n"
			}
			config := fmt.Sprintf("proxies:\n  - {name: Front, type: socks5, server: 127.0.0.1, port: %d}\n  - {name: End, type: socks5, server: private-exit.invalid, port: %d, dialer-proxy: %s, username: private-user, password: fixture-secret}\n%srules: ['MATCH,DIRECT']\n", entry.port, exit.port, parent, group)
			var report NodeDiagnosis
			if online {
				e := featureEngine(t, config)
				report = currentRPCDiagnosis(t, e, "End", target.URL)
				if globalGroupNow(t, "Pick") != "Front" || len(allProxies()["End"].DelayHistory()) > 0 {
					t.Fatal("诊断改变了正式节点的选择或健康记录")
				}
			} else {
				e := previewEngine(t)
				report = stoppedDiagnosis(t, e, nodeDiagnosisOptions{Config: config, Name: "End", URL: target.URL, Timeout: 2500, RequestID: "chain-test"})
			}
			if report.Status != "success" || report.Name != "End" || !strings.EqualFold(report.Type, "Socks5 -> Socks5") ||
				entry.count(exit.port) != 1 || exit.count(port) != 1 || entry.count(port) != 0 {
				t.Fatalf("未沿所选入口到达出口：%+v", report)
			}
			want := fmt.Sprintf("127.0.0.1:%d", entry.port)
			if !slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool {
				return s.ID == "entry_connect" && (s.ActualAddress == want || s.ObservedAddress == want)
			}) ||
				!slices.ContainsFunc(report.Steps, func(s DiagnosisStep) bool { return s.ID == "chain" && s.Status == "ok" && len(s.Events) >= 4 }) {
				t.Fatalf("报告缺少真实入口或下游协商：%+v", report)
			}
			data, _ := json.Marshal(report)
			if strings.Contains(string(data), "fixture-secret") || strings.Contains(string(data), "private-user") {
				t.Fatal("诊断暴露了节点凭据")
			}
		})
	}
}
