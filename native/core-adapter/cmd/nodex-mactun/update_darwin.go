//go:build darwin && !ios

package main

import (
	"debug/macho"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"

	"nodex/core-adapter/internal/mactun"
)

// destination 仅由程序指定，生产环境固定为 HelperPath。传输截断、签名、
// 版本或架构任一校验失败，都不会触碰系统已安装的助手，也不会启动外部进程。
func installSignedUpdate(r io.Reader, destination string) error {
	version, size, err := mactun.ReadUpdateHeader(r)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(destination), ".nodex-upgrade-*")
	if err != nil {
		return err
	}
	path := tmp.Name()
	defer os.Remove(path)
	_, err = io.CopyN(tmp, r, size)
	if err == nil {
		err = tmp.Sync()
	}
	if err = errors.Join(err, tmp.Close()); err != nil {
		return err
	}
	if !verifyHelper(path, version) {
		return errors.New("TUN 助手升级签名无效")
	}
	// 发布包按架构单独构建，拒绝非原生架构和非可执行文件。
	binary, err := macho.Open(path)
	if err != nil {
		return err
	}
	binary.Close()
	if binary.Type != macho.TypeExec || !((runtime.GOARCH == "arm64" && binary.Cpu == macho.CpuArm64) || (runtime.GOARCH == "amd64" && binary.Cpu == macho.CpuAmd64)) {
		return errors.New("TUN 助手升级架构无效")
	}
	if err = os.Chmod(path, 0755); err != nil {
		return err
	}
	return os.Rename(path, destination)
}
