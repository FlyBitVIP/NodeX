//go:build !android

package coreadapter

import (
	"errors"
	"io"
	"runtime"
	"sync"

	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
)

var tunState struct {
	sync.Mutex
	listener     io.Closer
	pendingGuard io.Closer
}

func platformTunSupported() bool {
	if runtime.GOOS == "windows" {
		return preflightTun() == nil
	}
	if runtime.GOOS == "linux" {
		return linuxTunAvailable()
	}
	return runtime.GOOS == "darwin" || runtime.GOOS == "ios"
}
func tunActive() bool {
	tunState.Lock()
	defer tunState.Unlock()
	return tunState.listener != nil || packetFlowActive()
}

func (e *Engine) setTunLocked(enabled bool) error {
	if !enabled {
		return stopTun()
	}
	if packetFlowActive() {
		return nil
	}
	if !ownsDesktopTun() {
		return failure("OS_VPN_REQUIRED", "请由 NetworkExtension 提供 PacketFlow", false)
	}
	if e.state != "running" {
		return failure("NOT_RUNNING", "请先连接后开启 TUN", false)
	}
	if err := e.preflightTunLocked(); err != nil {
		return err
	}
	if e.desktopTun != nil {
		return e.startDesktopTunLocked(e.desktopTun.open)
	}
	return e.startDesktopTunLocked(e.openPlatformTun)
}

// 只在设备和防护都就绪后发布监听。创建失败不能覆盖当前代理，也不能留下半启动的 TUN。
func (e *Engine) startDesktopTunLocked(open func(LC.Tun, tunBackend) (io.Closer, error)) error {
	tunState.Lock()
	defer tunState.Unlock()
	if tunState.listener != nil {
		return nil
	}
	if err := releasePendingGuardLocked(); err != nil {
		return err
	}
	options := runtimeDesktopTunOptions(e.appliedSettings.Tun, e.current.General)
	// 系统禁用 IPv6 时，netlink 连本地虚拟地址也无法写入。只在实际创建时读取系统状态。
	if linuxTunIPv6Disabled() {
		options.Inet6Address = nil
	}
	listener, err := open(options, e.tunRouter())
	if err != nil {
		return err
	}
	tunState.listener = listener
	return nil
}

func openDesktopTun(options LC.Tun, router tunBackend) (io.Closer, error) {
	created, err := sing_tun.New(options, router)
	if err != nil {
		return nil, failure("TUN_START_FAILED", "TUN 启动失败，现有代理继续运行："+err.Error(), true)
	}
	// 网卡创建成功后才能取得系统接口标识。防护未就绪时一并回收网卡，
	// 不向界面报告一个仍能绕过代理的已连接状态。
	guard, err := startTunGuard(options.Device, options.RouteExcludeAddress)
	if err != nil {
		err = errors.Join(err, created.Close())
		return nil, failure("TUN_START_FAILED", "无法启用 TUN 防泄漏保护："+err.Error(), true)
	}
	if guard != nil {
		return &guardedTun{listener: created, guard: guard}, nil
	}
	return created, nil
}

type guardedTun struct {
	listener io.Closer
	guard    io.Closer
}

func (t *guardedTun) Close() error {
	// 网卡关闭期间仍保持保护。两项都尝试释放，避免失败重试时再次关闭已释放的资源。
	var err error
	if t.listener != nil {
		err = t.listener.Close()
		if err == nil {
			t.listener = nil
		}
	}
	if t.guard != nil {
		guardErr := t.guard.Close()
		if guardErr == nil {
			t.guard = nil
		}
		err = errors.Join(err, guardErr)
	}
	return err
}

func ownsDesktopTun() bool {
	return runtime.GOOS == "windows" || runtime.GOOS == "linux" || runtime.GOOS == "darwin"
}

// 防护未完全撤销时只保留清理句柄。后续断开、退出或重新建卡可以重试，
// 但不能把已经销毁的网卡当作活动监听，也不能让两套防护交叠。
func releasePendingGuardLocked() error {
	if tunState.pendingGuard == nil {
		return nil
	}
	if err := tunState.pendingGuard.Close(); err != nil {
		if problem, ok := err.(*APIError); ok && problem.Code == "TUN_GUARD_RESTART_REQUIRED" {
			return problem
		}
		return failure("TUN_STOP_FAILED", "撤销虚拟网卡防护失败："+err.Error(), true)
	}
	tunState.pendingGuard = nil
	return nil
}

func stopTun() error {
	tunState.Lock()
	defer tunState.Unlock()
	defer stopPacketFlow()
	listener := tunState.listener
	if listener == nil {
		return releasePendingGuardLocked()
	}
	// sing_tun 在 Close 入口即标记关闭，底层路由清理失败也不会恢复监听。
	// 必须先撤下活动引用，避免重连误报已开启或再次关闭同一文件描述符。
	tunState.listener = nil
	if err := listener.Close(); err != nil {
		if device, ok := listener.(*guardedTun); ok {
			tunState.pendingGuard = device.guard
			var problem *APIError
			if device.listener == nil && errors.As(err, &problem) && problem.Code == "TUN_GUARD_RESTART_REQUIRED" {
				return problem
			}
		}
		return failure("TUN_STOP_FAILED", "移除虚拟网卡失败："+err.Error(), true)
	}
	return nil
}
