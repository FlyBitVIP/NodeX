//go:build windows || (linux && !android) || (darwin && !ios)

package coreadapter

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type desktopTestTun func() error

func (close desktopTestTun) Close() error { return close() }

func installDesktopTestTun(t *testing.T, close desktopTestTun) {
	t.Helper()
	tunState.Lock()
	if tunState.listener != nil {
		tunState.Unlock()
		t.Fatal("测试前已有虚拟网卡")
	}
	tunState.listener = close
	tunState.Unlock()
	t.Cleanup(func() {
		tunState.Lock()
		tunState.listener = nil
		tunState.Unlock()
	})
}

func TestDesktopExitSavesActualSwitchesBeforeCleanupDuringResourceUpdate(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	e.state, e.systemProxy, e.resourceUpdates = "running", true, 1
	if _, err := e.invoke("core.mode", `{"mode":"direct"}`); err != nil {
		t.Fatal(err)
	}
	want := desktopNetworkState{SystemProxy: true, Tun: true}
	checkSaved := func() {
		t.Helper()
		if saved, err := e.desktopResumeLocked(); err != nil || saved != want {
			t.Fatalf("清理前必须保存实际状态，得到 %+v，错误 %v", saved, err)
		}
	}
	var proxyCleared, tunCleared bool
	e.systemProxySetter = func(enabled bool, _ int) error {
		checkSaved()
		proxyCleared = !enabled
		return nil
	}
	installDesktopTestTun(t, func() error { checkSaved(); tunCleared = true; return nil })
	if err := e.ShutdownDesktop(); err != nil {
		t.Fatal(err)
	}
	if !proxyCleared || !tunCleared || tunActive() || e.systemProxy {
		t.Fatal("资源更新期间退出仍应释放两项系统资源")
	}
	if _, err := e.invoke("core.start", `{}`); err == nil || err.(*APIError).Code != "DESKTOP_EXITING" {
		t.Fatalf("退出后不能处理迟到的启动请求：%v", err)
	}
	if _, err := e.startLocked(StartOptions{}); err == nil || err.(*APIError).Code != "DESKTOP_EXITING" {
		t.Fatalf("退出后不能通过宿主交接重新启动内核：%v", err)
	}
	// 下一个内核可以读到保存值，读取本身不会接管系统网络。
	next := NewEngine()
	if err := next.Initialize(e.dataDir); err != nil {
		t.Fatal(err)
	}
	if next.mode != "direct" {
		t.Fatalf("桌面退出后应恢复出站模式：%s", next.mode)
	}
	if saved, err := next.invoke("core.desktopResume", `{}`); err != nil || saved != want || next.systemProxy || tunActive() {
		t.Fatalf("重启后的恢复状态无效：%+v，错误 %v", saved, err)
	}
	if err := next.ShutdownDesktop(); err != nil {
		t.Fatal(err)
	}
	if saved, err := next.desktopResumeLocked(); err != nil || saved != (desktopNetworkState{}) {
		t.Fatalf("两项关闭时应覆盖旧状态：%+v，错误 %v", saved, err)
	}
}

func TestDesktopExitRetriesAfterIndependentCleanupFailure(t *testing.T) {
	for _, failed := range []string{"proxy", "tun", "save"} {
		t.Run(failed, func(t *testing.T) {
			e := NewEngine()
			e.dataDir, e.systemProxy = t.TempDir(), true
			path := filepath.Join(e.dataDir, desktopNetworkFile)
			if failed == "save" {
				if err := os.Mkdir(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			proxyCalls, tunCalls := 0, 0
			e.systemProxySetter = func(bool, int) error {
				proxyCalls++
				if proxyCalls == 1 && failed == "proxy" {
					return errors.New("模拟代理失败")
				}
				return nil
			}
			installDesktopTestTun(t, func() error {
				tunCalls++
				if tunCalls == 1 && failed == "tun" {
					return errors.New("模拟网卡失败")
				}
				return nil
			})
			if err := e.ShutdownDesktop(); err == nil || proxyCalls != 1 || tunCalls != 1 || e.desktopExited {
				t.Fatalf("一次失败仍应独立尝试两项清理：代理 %d，网卡 %d，错误 %v", proxyCalls, tunCalls, err)
			}
			if failed == "save" {
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
			if err := e.ShutdownDesktop(); err != nil || e.systemProxy || tunActive() {
				t.Fatalf("重试应清除剩余资源：%v", err)
			}
			if saved, err := e.desktopResumeLocked(); err != nil || !saved.SystemProxy || !saved.Tun {
				t.Fatalf("重试必须保留最先退出时的状态：%+v，错误 %v", saved, err)
			}
		})
	}
}
