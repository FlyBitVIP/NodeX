//go:build linux && !android && with_gvisor

package coreadapter

import (
	"os"
	"testing"

	"github.com/metacubex/gvisor/pkg/tcpip/link/fdbased"
	"github.com/metacubex/gvisor/pkg/tcpip/stack"
	"golang.org/x/sys/unix"
)

// 只统计 eventfd，避免把 Go 运行时、临时目录和其他测试的普通文件误算成 TUN 资源。
func linuxTunEventFDs(t *testing.T) int {
	t.Helper()
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, entry := range entries {
		target, err := os.Readlink("/proc/self/fd/" + entry.Name())
		// ReadDir 自身用过的目录句柄通常已在返回前关闭。
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if target == "anon_inode:[eventfd]" {
			n++
		}
	}
	return n
}

// Linux 与 Android 的 sing-tun 均使用 gVisor 的 Readv 路径。用 socketpair
// 代替网卡即可让真实读循环阻塞或收到 EOF，无需管理员权限，也不改变系统路由。
func TestLinuxTunDispatcherReleasesEventFD(t *testing.T) {
	for _, mode := range []string{"detach", "eof-before-detach", "concurrent-eof"} {
		t.Run(mode, func(t *testing.T) {
			before := linuxTunEventFDs(t)
			for i := 0; i < 10; i++ {
				runLinuxTunDispatcherCycle(t, mode)
				if after := linuxTunEventFDs(t); after != before {
					t.Fatalf("第 %d 轮后 eventfd 数量变化：%d → %d", i+1, before, after)
				}
			}
		})
	}
}

func runLinuxTunDispatcherCycle(t *testing.T, mode string) {
	t.Helper()
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(pair[0])
	defer unix.Close(pair[1])
	ep, err := fdbased.New(&fdbased.Options{
		FDs: []int{pair[0]}, MTU: 1500, ProcessorsPerChannel: 1,
		PacketDispatchMode: fdbased.Readv,
	})
	if err != nil {
		t.Fatal(err)
	}
	// 只测试停机信号，不向读循环写入数据包。
	ep.Attach(struct{ stack.NetworkDispatcher }{})
	defer ep.Close()
	defer ep.Attach(nil)
	switch mode {
	case "eof-before-detach":
		if err := unix.Shutdown(pair[1], unix.SHUT_WR); err != nil {
			t.Fatal(err)
		}
		ep.Wait()
		// 若读循环退出时释放停止信号，下一次分配可能复用同一文件描述符编号。
		// 随后卸载时需避免向复用的编号写入停止信号或关闭新句柄。
		guard, err := unix.Eventfd(0, unix.EFD_CLOEXEC|unix.EFD_NONBLOCK)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Close(guard)
		ep.Attach(nil)
		var buf [8]byte
		if _, err := unix.Read(guard, buf[:]); err != unix.EAGAIN {
			t.Fatalf("停机操作干扰了无关 eventfd：%v", err)
		}
	case "concurrent-eof":
		done := make(chan error, 1)
		go func() { done <- unix.Shutdown(pair[1], unix.SHUT_WR) }()
		ep.Attach(nil)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	default:
		ep.Attach(nil)
	}
	ep.Wait()
	if _, err := unix.FcntlInt(uintptr(pair[0]), unix.F_GETFD, 0); err != nil {
		t.Fatalf("停机时误关了调用方持有的描述符：%v", err)
	}
}
