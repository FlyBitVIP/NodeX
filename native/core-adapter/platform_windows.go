//go:build windows

package coreadapter

import (
	"fmt"
	"syscall"

	"golang.org/x/sys/windows"
)

const internetSettings = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

// Windows 的网络错误来自 Winsock，与 Go 为 POSIX 兼容提供的 errno 数值不同。
const (
	listenAddrInUse    = windows.WSAEADDRINUSE
	listenAccessDenied = windows.WSAEACCES
	listenAddrNotAvail = windows.WSAEADDRNOTAVAIL
)

type proxyValue struct {
	Exists  bool   `json:"exists"`
	String  string `json:"string,omitempty"`
	Integer uint64 `json:"integer,omitempty"`
	Kind    string `json:"kind"`
}
type proxyBackup struct {
	Values    map[string]proxyValue `json:"values"`
	Server    string                `json:"server"`
	Restoring bool                  `json:"restoring,omitempty"`
}

func platformSystemProxySupported() bool { return true }
func preflightTun() error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return failure("PERMISSION_REQUIRED", "TUN 需要管理员权限，请以管理员身份启动 Nodex；当前代理不会关闭", false)
	}
	return nil
}

func (e *Engine) setPlatformProxyLocked(enabled bool, port int) error {
	dataDir := e.dataDir
	if enabled && (port <= 0 || port > 65535) {
		return failure("SYSTEM_PROXY_PORT_DISABLED", "Mixed 端口未启用，不能设置系统代理", false)
	}
	if !enabled {
		return restoreSystemProxyIfOwned(dataDir)
	}
	return enableWindowsProxy(dataDir, fmt.Sprintf("127.0.0.1:%d", port), openProxyRegistry, notifyProxyChanged)
}

func notifyProxyChanged() error {
	wininet := syscall.NewLazyDLL("wininet.dll")
	proc := wininet.NewProc("InternetSetOptionW")
	for _, option := range []uintptr{39, 37} {
		result, _, err := proc.Call(0, option, 0, 0)
		if result == 0 {
			return failure("SYSTEM_PROXY_FAILED", fmt.Sprintf("通知系统代理更新失败：%v", err), true)
		}
	}
	return nil
}
