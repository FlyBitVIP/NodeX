package coreadapter

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/profile/cachefile"
)

func TestProviderReadyAndConfirmedFailureRestoresWorkingConfig(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "proxies:\n  - {name: Remote-A, type: socks5, server: 127.0.0.1, port: %d}\n", upstream.Port)
	}))
	defer provider.Close()
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer broken.Close()
	makeConfig := func(url string) string {
		return fmt.Sprintf("proxy-providers:\n  remote: {type: http, url: '%s', interval: 0}\nproxy-groups:\n  - {name: Proxy, type: select, use: [remote]}\nrules: ['MATCH,Proxy']\n", url)
	}
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	t.Cleanup(func() { _ = cachefile.Cache().Close() })
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	e.port = probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	invoke := func(method string, payload any) Reply {
		t.Helper()
		buf, _ := json.Marshal(payload)
		var result Reply
		if err := json.Unmarshal([]byte(e.Invoke(method, string(buf))), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	result := invoke("core.start", StartOptions{Config: makeConfig(provider.URL), Revision: "working", Mode: "rule"})
	if !result.OK {
		t.Fatalf("provider启动失败：%+v", result.Error)
	}
	defer e.Invoke("core.stop", "{}")
	snapshot := e.snapshotLocked()
	if len(snapshot.Nodes) != 1 || snapshot.Nodes[0].Name != "Remote-A" {
		t.Fatalf("启动成功早于真实provider加载：%+v", snapshot.Nodes)
	}
	echo := startEcho(t)
	connection := connectSocks(t, echo, e.port)
	defer connection.Close()
	connection.SetDeadline(time.Now().Add(5 * time.Second))
	connection.Write([]byte("before"))
	buf := make([]byte, 6)
	if _, err := io.ReadFull(connection, buf); err != nil {
		t.Fatal(err)
	}
	result = invoke("core.start", StartOptions{Config: makeConfig(broken.URL), Revision: "bad", Mode: "rule"})
	if result.OK || result.Error.Code != "RECONNECT_REQUIRED" {
		t.Fatalf("未经确认就重建了配置：%+v", result)
	}
	connection.Write([]byte("still"))
	buf = make([]byte, 5)
	if _, err := io.ReadFull(connection, buf); err != nil {
		t.Fatal("普通失败配置破坏已有连接：", err)
	}
	result = invoke("core.start", StartOptions{Config: makeConfig(broken.URL), Revision: "bad", Mode: "rule", ConfirmReconnect: true})
	if result.OK || result.Error.Code != "RELOAD_FAILED" {
		t.Fatalf("未反馈重建失败恢复：%+v", result)
	}
	if e.state != "running" || e.revision != "working" {
		t.Fatalf("旧配置没有恢复：%s %s", e.state, e.revision)
	}
	recovered := connectSocks(t, echo, e.port)
	defer recovered.Close()
	recovered.SetDeadline(time.Now().Add(5 * time.Second))
	recovered.Write([]byte("restored"))
	buf = make([]byte, 8)
	if _, err := io.ReadFull(recovered, buf); err != nil || string(buf) != "restored" {
		t.Fatalf("恢复后的真实连接不可用：%q %v", buf, err)
	}
}

func TestExplicitBusyPortIsRejectedAndAutomaticPortIsReal(t *testing.T) {
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	port := occupied.Addr().(*net.TCPAddr).Port
	e := NewEngine()
	e.port = port
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	config := "rules: ['MATCH,DIRECT']\n"
	buf, _ := json.Marshal(StartOptions{Config: config, Port: &port})
	var reply Reply
	json.Unmarshal([]byte(e.Invoke("core.start", string(buf))), &reply)
	if reply.OK || reply.Error == nil || reply.Error.Code != "PORT_IN_USE" || e.state != "stopped" {
		t.Fatalf("显式端口冲突没有安全拒绝：%+v", reply)
	}
	if want := fmt.Sprintf("本地端口 %d 已被占用，请更换端口或关闭占用它的程序。", port); reply.Error.Message != want {
		t.Fatalf("端口冲突提示不正确：%q", reply.Error.Message)
	}
	buf, _ = json.Marshal(StartOptions{Config: config})
	json.Unmarshal([]byte(e.Invoke("core.start", string(buf))), &reply)
	if !reply.OK || e.port == port {
		t.Fatalf("自动端口没有避开已占用端口：%+v", reply)
	}
	defer e.Invoke("core.stop", "{}")
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", e.port), time.Second)
	if err != nil {
		t.Fatal("snapshot端口没有真实监听：", err)
	}
	conn.Close()
}

func TestListenerFailurePreservesCauseOnlyInLogs(t *testing.T) {
	e := NewEngine()
	for _, tc := range []struct {
		name  string
		cause error
		want  string
	}{
		{"拒绝访问", listenAccessDenied, "系统拒绝监听本地端口 7890，请检查端口权限或更换端口。"},
		{"地址不可用", listenAddrNotAvail, "无法监听本地端口 7890，请检查监听地址是否属于本机。"},
		{"其他错误", errors.New("unknown socket error"), "无法监听本地端口 7890，请检查监听设置后重试。"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cause := &net.OpError{Op: "listen", Net: "tcp", Err: os.NewSyscallError("bind", tc.cause)}
			api := e.listenerFailure("LISTEN_FAILED", "本地端口 7890", cause)
			if api.Message != tc.want || api.Code != "LISTEN_FAILED" || !api.Retryable {
				t.Fatalf("监听失败返回值不正确：%+v", api)
			}
			record := e.logs.ordered.Back().Value.(LogRecord)
			if record.Level != "error" || !strings.Contains(record.Message, cause.Error()) {
				t.Fatalf("错误日志缺少原始原因：%+v", record)
			}
		})
	}
}
