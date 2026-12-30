//go:build darwin && !ios

package coreadapter

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	LC "github.com/metacubex/mihomo/listener/config"
	"golang.org/x/sys/unix"
	"nodex/core-adapter/internal/mactun"
)

// 实测本机 Unix 套接字、进程身份和控制连接退出，不申请管理员权限或配置真实路由。
func macTestPair(t *testing.T) (*net.UnixConn, *net.UnixConn) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "nodex-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Remove(dir) })
	addr := &net.UnixAddr{Net: "unix", Name: filepath.Join(dir, "test")}
	server, err := net.ListenUnix("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client, err := net.DialUnix("unix", nil, addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	host, err := server.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { host.Close() })
	return host, client
}

func TestMacTunPeerAndRejectWrongDevice(t *testing.T) {
	host, client := macTestPair(t)
	if err := mactun.CheckPeer(client, os.Getpid()); err != nil {
		t.Fatal(err)
	}
	if err := mactun.CheckPeer(client, 1); err == nil {
		t.Fatal("错误的 PID 通过了校验")
	}
	if os.Geteuid() != 0 && mactun.CheckPeer(host, 0) == nil {
		t.Fatal("非 root 冒充授权助手")
	}
	file, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	exclude, err := tunRouteExclusions(nil, true)
	if err != nil {
		t.Fatal(err)
	}
	sent := make(chan error, 1)
	go func() {
		if _, err := mactun.ReadRequest(client); err != nil {
			sent <- err
			return
		}
		_, _, err := client.WriteMsgUnix([]byte{1}, unix.UnixRights(int(file.Fd())), nil)
		sent <- err
	}()
	if _, err := receiveMacTun(host, mactun.Request{Exclude: exclude}); err == nil {
		t.Fatal("普通文件不能用作网卡")
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
}

func TestMacTunAuthorizationFailureAndRecovery(t *testing.T) {
	e, probe := startDesktopTunProbe(t)
	if reply := featureCall(t, e, "core.stop", nil); !reply.OK {
		t.Fatal(reply.Error)
	}
	enabled := true
	opts := StartOptions{Config: desktopTunProfile, Tun: &enabled}
	probe.openErr = failure("TUN_START_FAILED", "已取消管理员授权", true)
	if reply := featureCall(t, e, "core.start", opts); reply.OK || reply.Error.Code != "TUN_START_FAILED" {
		t.Fatalf("授权失败必须回报失败：%+v", reply)
	}
	if e.state != "stopped" || e.current != nil || e.dnsListener != nil || len(e.localListeners) != 0 || tunActive() {
		t.Fatal("授权取消后仍有监听或活动配置")
	}
	probe.openErr = nil
	if reply := featureCall(t, e, "core.start", opts); !reply.OK || !tunActive() {
		t.Fatalf("重新连接失败：%+v", reply.Error)
	}
}

func TestMacTunHelperDisconnect(t *testing.T) {
	for _, unexpected := range []bool{false, true} {
		t.Run(map[bool]string{false: "正常断开", true: "助手提前退出"}[unexpected], func(t *testing.T) {
			e, probe := startDesktopTunProbe(t)
			if reply := featureCall(t, e, "core.stop", nil); !reply.OK {
				t.Fatal(reply.Error)
			}
			host, client := macTestPair(t)
			done := make(chan struct{})
			e.desktopTun.open = func(options LC.Tun, router tunBackend) (io.Closer, error) {
				// 模拟网卡，仅在本机回环监听。实际使用正常的退出监听器和状态机。
				listener, err := probe.open(options, router)
				if err != nil {
					return nil, err
				}
				s := &macTunSession{listener: listener, control: host, ended: make(chan struct{})}
				go func() { e.watchMacTun(s); close(done) }()
				return s, nil
			}
			if _, err := e.invoke("core.start", `{"config":"rules: ['MATCH,DIRECT']","tun":true}`); err != nil {
				t.Fatal(err)
			}
			if unexpected {
				client.Close()
			} else {
				go func() { io.Copy(io.Discard, client); client.Close() }()
				if reply := featureCall(t, e, "core.stop", nil); !reply.OK {
					t.Fatal(reply.Error)
				}
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("等待退出超时")
			}
			if e.state != "stopped" || tunActive() || e.current != nil || probe.closes != 2 || unexpected != (e.lastError != "") {
				state, _ := json.Marshal(e.snapshotLocked())
				t.Fatalf("清理状态错误：%s", state)
			}
		})
	}
}
