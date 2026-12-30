//go:build !linux || android

package main

import "errors"

func runLinuxDesktopStdio(_ string) error {
	return errors.New("桌面标准输入输出通道仅用于 Linux 客户端")
}
