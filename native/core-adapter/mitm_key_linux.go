//go:build linux && !android

package coreadapter

import (
	"errors"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

const mitmPlatformSupported = true

// Linux 桌面即使没有统一的钥匙串服务也能使用；私钥仅存放在本用户的 0600 文件中。
func protectMitmKey(data []byte, _ *mitmKeyState) ([]byte, error) {
	return append([]byte(nil), data...), nil
}

func unprotectMitmKey(data []byte, _ *mitmKeyState) ([]byte, error) {
	return append([]byte(nil), data...), nil
}

func checkMitmSettingsDir(directory string) error {
	var info unix.Stat_t
	if err := unix.Lstat(directory, &info); err != nil {
		return err
	}
	if info.Mode&unix.S_IFMT != unix.S_IFDIR || info.Uid != uint32(os.Geteuid()) || info.Mode&0077 != 0 {
		return errors.New("调试数据目录必须仅当前用户可访问")
	}
	return nil
}

func readMitmSettingsFile(directory string) ([]byte, error) {
	if err := checkMitmSettingsDir(directory); err != nil {
		return nil, err
	}
	path := mitmSettingsPath(directory)
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	var info unix.Stat_t
	if err := unix.Fstat(fd, &info); err != nil {
		return nil, err
	}
	if info.Mode&unix.S_IFMT != unix.S_IFREG || info.Uid != uint32(os.Geteuid()) || info.Mode&0077 != 0 {
		return nil, errors.New("调试设置文件必须是当前用户的私有普通文件")
	}
	return io.ReadAll(io.LimitReader(file, (64<<10)+1))
}
