package coreadapter

import (
	"errors"
	"os"
)

func publishSeedGeoResource(source, destination string) error {
	// Android 应用沙箱禁止硬链接。主界面和 VPN 共用同进程内核，
	// Initialize 已串行，资源更新也必须等初始化完成。
	if _, err := os.Lstat(destination); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			return os.ErrExist
		}
		return err
	}
	return os.Rename(source, destination)
}
