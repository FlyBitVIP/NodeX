//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"syscall"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func listenLocal(dataDir string) (net.Listener, error) {
	name, sid, err := localPipeIdentity()
	if err != nil {
		return nil, err
	}
	// 明确拒绝网络登录身份，只有当前用户和 LocalSystem 可调用本机核心。
	sddl := fmt.Sprintf("D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;GA;;;%s)", sid)
	return winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: sddl, MessageMode: false, InputBufferSize: 65536, OutputBufferSize: 65536})
}

func localPipeIdentity() (string, string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", "", err
	}
	sid := user.User.Sid.String()
	name := `\\.\pipe\nodex-` + sid
	return name, sid, nil
}

func dialLocal(ctx context.Context, dataDir string) (net.Conn, error) {
	name, _, err := localPipeIdentity()
	if err != nil {
		return nil, err
	}
	return winio.DialPipeContext(ctx, name)
}

func waitForHostExit(ctx context.Context, pid uint32) error {
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("等待旧核心进程退出失败：%w", err)
	}
	defer windows.CloseHandle(handle)
	timeout := uint32(5000)
	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return ctx.Err()
		}
		timeout = uint32(remaining.Milliseconds())
	}
	status, err := windows.WaitForSingleObject(handle, timeout)
	if err != nil {
		return err
	}
	if status != windows.WAIT_OBJECT_0 {
		return fmt.Errorf("旧核心未在期限内退出，保留当前安装")
	}
	return nil
}

func configureChild(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }
