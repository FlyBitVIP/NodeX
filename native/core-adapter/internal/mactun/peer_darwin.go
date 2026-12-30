//go:build darwin && !ios

package mactun

import (
	"encoding/hex"
	"errors"
	"net"

	"golang.org/x/sys/unix"
)

// Apple 签名要求中的证书指纹为 20 字节，必须是完整十六进制。
func ValidHash(hash string) bool {
	if len(hash) != 40 {
		return false
	}
	_, err := hex.DecodeString(hash)
	return err == nil
}

// 宿主仅接收系统服务提供的设备。非零 PID 可用于校验指定的本地对端。
func CheckPeer(conn *net.UnixConn, hostPID int) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var check error
	err = raw.Control(func(fd uintptr) {
		if hostPID == 0 {
			var cred *unix.Xucred
			cred, check = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
			if check == nil && cred.Uid != 0 {
				check = errors.New("未获管理员授权")
			}
		} else {
			var pid int
			pid, check = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
			if check == nil && pid != hostPID {
				check = errors.New("宿主进程已变化")
			}
		}
	})
	return errors.Join(err, check)
}
