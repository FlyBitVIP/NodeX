package coreadapter

import (
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestMitmOwnerLeaseHelper(t *testing.T) {
	if os.Getenv("NODEX_TEST_MITM_LEASE_OWNER") != "1" {
		return
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func TestMitmOwnerLeaseStopsOnlyTheDebugListener(t *testing.T) {
	owner := exec.Command(os.Args[0], "-test.run=^TestMitmOwnerLeaseHelper$")
	owner.Env = append(os.Environ(), "NODEX_TEST_MITM_LEASE_OWNER=1")
	input, err := owner.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := owner.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() {
		_ = owner.Wait()
		close(exited)
	}()
	t.Cleanup(func() {
		_ = input.Close()
		select {
		case <-exited:
		case <-time.After(2 * time.Second):
			_ = owner.Process.Kill()
			<-exited
		}
	})

	engine := NewEngine()
	engine.dataDir = t.TempDir()
	engine.state = "running" // 模拟正常转发已在运行，测试只操作独立的调试监听。
	invoke := func(method, payload string) any {
		t.Helper()
		result, err := engine.invoke(method, payload)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	invoke("mitm.configure", `{"hosts":["localhost"]}`)
	invoke("mitm.certificate", "{}")
	enabled := fmt.Sprintf(`{"enabled":true,"ownerPid":%d}`, owner.Process.Pid)
	if _, err := engine.invoke("mitm.set", `{"enabled":true,"ownerPid":4294967295}`); err == nil {
		t.Fatal("无法确认宿主时启动了监听")
	}
	status := invoke("mitm.set", enabled).(mitmStatus)
	t.Cleanup(func() { _, _ = engine.invoke("mitm.set", `{"enabled":false}`) })
	if !status.Enabled {
		t.Fatal("有效的桌面宿主没有启动调试")
	}
	engine.mu.Lock()
	proxy := engine.mitmProxy
	engine.mu.Unlock()
	raw, err := net.DialTimeout("tcp4", status.ProxyAddress, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if err := owner.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-proxy.ctx.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("桌面宿主退出后仍未关闭调试")
	}
	_ = raw.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, err = raw.Read(make([]byte, 1))
	if networkErr, ok := err.(net.Error); err == nil || ok && networkErr.Timeout() {
		t.Fatalf("桌面宿主退出后仍有存活的调试连接：%v", err)
	}
	if got := invoke("mitm.get", "{}").(mitmStatus); got.Enabled || got.ProxyPassword != "" {
		t.Fatal("桌面宿主退出后仍可读取旧调试会话")
	}
	engine.mu.Lock()
	state := engine.state
	engine.mu.Unlock()
	if state != "running" {
		t.Fatalf("桌面宿主退出影响了独立的 VPN 状态：%s", state)
	}
}
