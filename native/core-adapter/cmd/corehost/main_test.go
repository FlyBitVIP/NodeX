package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	core "nodex/core-adapter"
)

func TestShutdownIsOnlyHostProtocolAndAcknowledgesBeforeExit(t *testing.T) {
	e := core.NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	var library core.Reply
	json.Unmarshal([]byte(e.Invoke("host.shutdown", "{}")), &library)
	if library.OK {
		t.Fatal("宿主退出命令泄漏到移动/JS内核API")
	}
	request := `{"id":"one","method":"host.shutdown","payload":{}}` + "\n"
	var output bytes.Buffer
	called := false
	serve(strings.NewReader(request), &output, e, func() {
		called = true
		if output.Len() == 0 {
			t.Error("尚未回送响应就退出宿主")
		}
	})
	var reply response
	if err := json.Unmarshal(output.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	if !called || !reply.OK || string(reply.ID) != `"one"` {
		t.Fatalf("安全退出协议不正确：%+v", reply)
	}
	output.Reset()
	serve(strings.NewReader(request), &output, e)
	if json.Unmarshal(output.Bytes(), &reply) != nil || reply.OK {
		t.Fatal("stdio通道不应接受退出宿主")
	}
}

func TestShutdownDoesNotExitWhenProxyRecoveryFails(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows系统代理快照恢复分支")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "system-proxy-backup.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	e := core.NewEngine()
	if err := e.Initialize(dir); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	called := false
	serve(strings.NewReader("{\"id\":1,\"method\":\"host.shutdown\"}\n"), &output, e, func() { called = true })
	var reply response
	if err := json.Unmarshal(output.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	if called || reply.OK || reply.Error == nil || reply.Error.Code != "SYSTEM_PROXY_RECOVERY_FAILED" {
		t.Fatalf("恢复失败仍退出：%+v", reply)
	}
}

func TestDesktopExitAcknowledgesAndFencesTheOldHost(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		t.Skip("独立桌面网络开关只在 Windows 和 Linux 提供")
	}
	e := core.NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	request := `{"id":"exit","method":"core.desktopExit"}` + "\n"
	var output bytes.Buffer
	var reply response
	serve(strings.NewReader(request), &output, e)
	if err := json.Unmarshal(output.Bytes(), &reply); err != nil || reply.OK {
		t.Fatal("普通 stdio 通道不能用桌面退出关闭宿主", err)
	}
	output.Reset()
	called := false
	serve(strings.NewReader(request), &output, e, func() {
		called = true
		if err := json.Unmarshal(output.Bytes(), &reply); err != nil || !reply.OK || string(reply.Data) == "" {
			t.Error("桌面宿主应在退出前响应成功并返回进程身份", err)
		}
	})
	var late core.Reply
	if err := json.Unmarshal([]byte(e.Invoke("core.start", "{}")), &late); err != nil || !called || late.OK || late.Error == nil || late.Error.Code != "DESKTOP_EXITING" {
		t.Fatalf("桌面退出必须阻止迟到启动：%+v，%v", late, err)
	}
}
