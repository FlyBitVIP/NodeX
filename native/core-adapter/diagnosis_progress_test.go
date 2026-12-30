package coreadapter

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// 从公开 IPC 读取，不直接使用工作协程内的状态；同时覆盖前端实际收到的 JSON 快照。
func readProgress(t *testing.T, e *Engine, id string, predicate func(NodeDiagnosis) bool) NodeDiagnosis {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); {
		probe := featureCall(t, e, "core.diagnosisProgress", map[string]any{"requestId": id})
		if !probe.OK {
			t.Fatal(probe.Error)
		}
		raw, _ := json.Marshal(probe.Data)
		var result NodeDiagnosis
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		if result.RequestID != id || result.Steps == nil {
			t.Fatal(string(raw))
		}
		if predicate(result) {
			return result
		}
		if result.Status != "running" {
			t.Fatalf("诊断提前结束：%s", raw)
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("未收到预期诊断进度")
	return NodeDiagnosis{}
}

func TestDiagnosisRPCStreamsRealConnectBeforeProxyResponds(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	release := make(chan struct{})
	unblock := func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}
	defer unblock()
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		in := bufio.NewReader(conn)
		req, err := http.ReadRequest(in)
		if err != nil || req.Method != "CONNECT" {
			return
		}
		<-release
		_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n")
		req, err = http.ReadRequest(in)
		if err == nil && req.Method == "HEAD" {
			_, _ = io.WriteString(conn, "HTTP/1.1 204 No Content\r\n\r\n")
		}
	}()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: Trace, type: http, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", ln.Addr().(*net.TCPAddr).Port))
	const id = "rpc-http"
	start := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "Trace", "url": "http://unit.invalid/", "requestId": id, "timeout": 4000})
	if !start.OK || start.Data.(map[string]any)["status"] != "running" {
		t.Fatal(start)
	}
	waiting := readProgress(t, e, id, func(r NodeDiagnosis) bool {
		return slices.ContainsFunc(r.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_connect" && s.Status == "ok" })
	})
	if waiting.Status != "running" || slices.ContainsFunc(waiting.Steps, func(s DiagnosisStep) bool { return s.ID == "url_test" || s.ID == "node_tls" }) {
		t.Fatal(waiting)
	}
	unblock()
	final := readProgress(t, e, id, func(r NodeDiagnosis) bool { return r.Status == "success" })
	foundPeer := slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_connect" && s.ActualAddress == ln.Addr().String() })
	foundHTTP := slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "url_test" && s.StatusCode == 204 })
	if !foundPeer || !foundHTTP || final.Type != "Http" && !strings.EqualFold(final.Type, "HTTP") {
		t.Fatalf("%+v", final)
	}
	// 前端退到后台期间可能来不及读取完成报告。模拟长时间后再读取同一个句柄。
	e.diagnoses.mu.Lock()
	run := e.diagnoses.items[id]
	e.diagnoses.mu.Unlock()
	run.mu.Lock()
	run.ended = time.Now().Add(-2 * time.Hour)
	run.mu.Unlock()
	reopened := readProgress(t, e, id, func(r NodeDiagnosis) bool { return r.Status == "success" })
	if reopened.FinishedAt != final.FinishedAt {
		t.Fatalf("重新读取的完成时间变化：%+v", reopened)
	}
}

func TestDiagnosisRPCTargetCertificateFailureIsNotNodeTLS(t *testing.T) {
	target := httptest.NewTLSServer(http.NotFoundHandler())
	defer target.Close()
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	const id = "target-cert"
	res := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "DIRECT", "requestId": id, "url": target.URL + "/private?token=sensitive", "timeout": 2000})
	if !res.OK {
		t.Fatal(res.Error)
	}
	final := readProgress(t, e, id, func(r NodeDiagnosis) bool { return r.Status == "error" })
	if !slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "target_tls" && s.Status == "error" }) {
		t.Fatal(final)
	}
	if slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool {
		return s.ID == "node_tls" || s.ID == "authentication" || s.ID == "url_test"
	}) {
		t.Fatal(final)
	}
	raw, _ := json.Marshal(final)
	if strings.Contains(string(raw), "sensitive") {
		t.Fatal("诊断暴露了测试请求参数")
	}
}

// 入口能接收 TCP 但在 ClientHello 后沉默。不能仅凭外层 deadline 再生成“协议”或“鉴权”失败。
func TestDiagnosisRPCStalledNodeTLSStopsAtHandshake(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err == nil {
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
			_, _ = io.Copy(io.Discard, conn)
		}
	}()
	cfg := fmt.Sprintf("proxies: [{name: Quiet, type: vless, tls: true, uuid: 975c1cb0-6454-4a72-ac67-44d7f9cfdbe2, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", ln.Addr().(*net.TCPAddr).Port)
	e := featureEngine(t, cfg)
	const id = "rpc-node-tls"
	start := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "Quiet", "requestId": id, "url": "https://unit.invalid/", "timeout": 650})
	if !start.OK {
		t.Fatal(start.Error)
	}
	final := readProgress(t, e, id, func(r NodeDiagnosis) bool { return r.Status == "error" })
	handshake := slices.IndexFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "node_tls" && s.Status == "error" })
	if handshake < 0 || !strings.Contains(final.Steps[handshake].Message, "ClientHello") {
		t.Fatalf("未定位到已发送的 ClientHello：%+v", final)
	}
	if !slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool {
		return s.ID == "entry_connect" && s.Status == "ok" && s.ActualAddress == ln.Addr().String()
	}) {
		t.Fatalf("TLS 超时后丢失了实际发送 ClientHello 的入口：%+v", final.Steps)
	}
	for _, step := range final.Steps {
		if step.ID != "entry_dns" && step.ID != "entry_connect" && step.ID != "node_tls" {
			t.Fatalf("报告出现未执行的阶段：%+v", step)
		}
	}
}

func TestDiagnosisRPCIdentifiesProxyAuthRejection(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusProxyAuthRequired)
	}))
	defer server.Close()
	cfg := fmt.Sprintf("proxies: [{name: Auth, type: http, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", server.Listener.Addr().(*net.TCPAddr).Port)
	e := featureEngine(t, cfg)
	const id = "rpc-auth-rejection"
	start := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "Auth", "requestId": id, "url": "http://unit.invalid/", "timeout": 2000})
	if !start.OK {
		t.Fatal(start.Error)
	}
	final := readProgress(t, e, id, func(r NodeDiagnosis) bool { return r.Status == "error" })
	if !slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "authentication" && s.Status == "error" }) ||
		slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "url_test" || s.ID == "target_tls" }) {
		t.Fatalf("HTTP 407 未归到代理鉴权：%+v", final)
	}
}

func TestDiagnosisRPCRefusedTCPDoesNotClassifyTheHostname(t *testing.T) {
	socket, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := socket.Addr().(*net.TCPAddr).Port
	socket.Close()
	config := fmt.Sprintf("hosts: {unauthorized.certificate.test: 127.0.0.1}\nproxies: [{name: Refused, type: http, server: unauthorized.certificate.test, port: %d}]\nrules: ['MATCH,DIRECT']", port)
	e := featureEngine(t, config)
	const id = "rpc-refused"
	res := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "Refused", "requestId": id, "url": "http://target.invalid/", "timeout": 3000})
	if !res.OK {
		t.Fatal(res.Error)
	}
	final := readProgress(t, e, id, func(r NodeDiagnosis) bool { return r.Status == "error" })
	if !slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_connect" && s.Status == "error" }) ||
		slices.ContainsFunc(final.Steps, func(s DiagnosisStep) bool { return s.ID != "entry_connect" && s.ID != "entry_dns" }) {
		t.Fatalf("连接被拒后产生了未执行的阶段：%+v", final)
	}
}
