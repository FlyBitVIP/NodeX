//go:build !windows && !linux

package coreadapter

import "runtime"

func preflightTun() error {
	if runtime.GOOS == "darwin" || runtime.GOOS == "ios" {
		return nil
	}
	return failure("OS_VPN_REQUIRED", "此平台需要系统 NetworkExtension 宿主管理 TUN", false)
}
