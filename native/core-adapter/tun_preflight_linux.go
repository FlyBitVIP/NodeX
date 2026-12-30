//go:build linux && !android

package coreadapter

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const linuxTunPath = "/dev/net/tun"

// Linux 没有 VpnService 的默认阻断机制。只在内核不支持 IPv6，或新、旧接口均
// 已禁用该协议时省去虚拟 IPv6 地址。不能仅凭当前没分到公网 IPv6 就撤销接管，
// 否则网络切换或稍后收到路由通告时，应用缓存的 IPv6 目标可能走物理默认路由。
func linuxTunIPv6Disabled() bool {
	const root = "/proc/sys/net/ipv6/conf"
	disabled := func(name string) bool {
		value, err := os.ReadFile(filepath.Join(root, name, "disable_ipv6"))
		return err == nil && strings.TrimSpace(string(value)) == "1"
	}
	if !disabled("default") {
		// ipv6.disable=1 或内核未编译 IPv6 时，相关的 sysctl 可能完全不存在。
		if _, err := os.Stat(root); !os.IsNotExist(err) {
			return false
		}
		fd, err := unix.Socket(unix.AF_INET6, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
		if err == nil {
			_ = unix.Close(fd)
		}
		return err == unix.EAFNOSUPPORT
	}
	interfaces, err := os.ReadDir(root)
	if err != nil {
		return false
	}
	for _, entry := range interfaces {
		switch entry.Name() {
		case "all", "default", "lo":
			continue
		}
		if !disabled(entry.Name()) {
			return false
		}
	}
	return true
}

func linuxTunAvailable() bool {
	device, err := os.Stat(linuxTunPath)
	return err == nil && device.Mode()&os.ModeCharDevice != 0
}

func preflightTun() error {
	if !linuxTunAvailable() {
		return failure("TUN_DEVICE_UNAVAILABLE", "系统未提供 /dev/net/tun，现有代理继续运行", false)
	}
	var effective [2]unix.CapUserData
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	if err := unix.Capget(&header, &effective[0]); err != nil || effective[0].Effective&(1<<unix.CAP_NET_ADMIN) == 0 {
		return failure("PERMISSION_REQUIRED", "Linux 虚拟网卡需要为 Nodex 内核授予 CAP_NET_ADMIN，现有代理继续运行", false)
	}
	handle, err := os.OpenFile(linuxTunPath, os.O_RDWR, 0)
	if err != nil {
		return failure("PERMISSION_REQUIRED", fmt.Sprintf("无法打开 Linux 虚拟网卡：%v", err), false)
	}
	_ = handle.Close()
	return nil
}
