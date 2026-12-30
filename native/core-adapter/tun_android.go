//go:build android

package coreadapter

import (
	"errors"
	"net/netip"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/metacubex/mihomo/common/lru"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/process"
	C "github.com/metacubex/mihomo/constant"
	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
	"golang.org/x/sys/unix"
)

type ProtectHandler interface {
	Protect(fd int32) (bool, error)
	TrafficApplication(protocol int32, localIP []byte, localPort int32, remoteIP []byte, remotePort int32) (string, error)
}
type protectState struct {
	handler ProtectHandler
	labels  *lru.LruCache[string, string]
}

func newProtectState(handler ProtectHandler) *protectState {
	return &protectState{handler: handler, labels: lru.New(
		lru.WithSize[string, string](128), lru.WithAge[string, string](60),
	)}
}

var androidProtection atomic.Pointer[protectState]
var androidTun struct {
	sync.Mutex
	listener *sing_tun.Listener
}

func platformTunSupported() bool { return true }
func preflightTun() error        { return nil }
func ownsDesktopTun() bool       { return false }
func init() {
	// CMFA 由宿主提供应用归属。交给 Mihomo 按 find-process-mode 决定查询时机，
	// 不提前遍历规则，也不覆盖用户设置的 off 或第一个已经命中的域名、IP 规则。
	process.DefaultPackageNameResolver = androidRulePackageName
	// 在任何代理启动之前安装稳定函数，运行中只交换回调指针。
	dialer.DefaultSocketHook = func(network, address string, conn syscall.RawConn) error {
		state := androidProtection.Load()
		if state == nil {
			return nil
		}
		var protectErr error
		if err := conn.Control(func(fd uintptr) {
			ok, err := state.handler.Protect(int32(fd))
			if err != nil || !ok {
				protectErr = errors.New("Android 拒绝保护代理出站 socket")
			}
		}); err != nil {
			return err
		}
		return protectErr
	}
}
func tunActive() bool {
	androidTun.Lock()
	defer androidTun.Unlock()
	return androidTun.listener != nil
}
func (e *Engine) setTunLocked(enabled bool) error {
	if !enabled {
		stopTun()
		return nil
	}
	if tunActive() {
		return nil
	}
	return failure("OS_VPN_REQUIRED", "请由 Android VpnService 授权并提供系统 TUN", false)
}

// SetAndroidTunFd 接收 detachFd 所有权；失败同样释放描述符，Java 端不能再次关闭该整数。
func SetAndroidTunFd(fd int32, handler ProtectHandler) string {
	defaultEngine.mu.Lock()
	defer defaultEngine.mu.Unlock()
	if fd <= 0 {
		if fd == 0 {
			_ = syscall.Close(0)
		}
		return encodeReply(nil, failure("INVALID_TUN_FD", "TUN 描述符无效", false))
	}
	if handler == nil || defaultEngine.state != "running" {
		_ = syscall.Close(int(fd))
		return encodeReply(nil, failure("NOT_RUNNING", "需要先启动内核并提供 protect 回调", false))
	}
	androidTun.Lock()
	defer androidTun.Unlock()
	if androidTun.listener != nil {
		_ = syscall.Close(int(fd))
		return encodeReply(nil, failure("TUN_ALREADY_RUNNING", "已有系统 TUN，拒绝替换以保护连接", false))
	}
	androidProtection.Store(newProtectState(handler))
	dupFD, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 3)
	_ = syscall.Close(int(fd))
	if err != nil {
		androidProtection.Store(nil)
		return encodeReply(nil, failure("TUN_FD_FAILED", "复制系统 TUN 失败", true))
	}
	// 此配置不启用 New 在接管 fd 之前检查的扩展选项；接管后的失败由 Listener 清理。
	options := LC.Tun{Enable: true, Device: "nodex", Stack: C.TunGvisor, MTU: 1500,
		FileDescriptor: dupFD, AutoRoute: false, AutoDetectInterface: false,
		DNSHijack: []string{"any:53"}, Inet4Address: []netip.Prefix{netip.MustParsePrefix("198.18.0.1/30")}}
	if tunCapturesIPv6("android", defaultEngine.current.General) {
		options.Inet6Address = []netip.Prefix{netip.MustParsePrefix(tunIPv6Address)}
	}
	created, err := sing_tun.New(options, defaultEngine.tunRouter())
	if err != nil {
		androidProtection.Store(nil)
		return encodeReply(nil, failure("TUN_START_FAILED", "系统 TUN 接入失败："+err.Error(), true))
	}
	androidTun.listener = created
	return encodeReply(map[string]bool{"tun": true}, nil)
}

func StopAndroidTunFd() string { stopTun(); return encodeReply(map[string]bool{"tun": false}, nil) }

func stopTun() error {
	androidTun.Lock()
	defer androidTun.Unlock()
	var err error
	if androidTun.listener != nil {
		err = androidTun.listener.Close()
		androidTun.listener = nil
	}
	androidProtection.Store(nil)
	return err
}
