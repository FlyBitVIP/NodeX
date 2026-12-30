//go:build windows

package main

import (
	"fmt"
	"golang.org/x/sys/windows"
	"os"
	"strings"
	"sync"
)

func validateElevationIdentity(ownerSID, eventName string) error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return fmt.Errorf("新核心未获得管理员权限")
	}
	_, sid, err := localPipeIdentity()
	if err != nil {
		return err
	}
	if ownerSID == "" || ownerSID != sid {
		return fmt.Errorf("提升权限的用户与原用户不一致，拒绝接管原核心")
	}
	prefix := `Local\nodex-uac-` + sid + "-"
	if !strings.HasPrefix(eventName, prefix) || len(eventName) < len(prefix)+32 || len(eventName) > 240 {
		return fmt.Errorf("提升权限的私有握手标识无效")
	}
	for _, c := range strings.TrimPrefix(eventName, prefix) {
		if !strings.ContainsRune("0123456789abcdefABCDEF-{}", c) {
			return fmt.Errorf("提升权限握手标识包含无效字符")
		}
	}
	return nil
}

// 停旧服务前先打开握手事件，避免旧服务已停才发现调用方无法完成握手。
func openElevationReady(ownerSID, eventName string) (func() error, func() error, func(), error) {
	if err := validateElevationIdentity(ownerSID, eventName); err != nil {
		return nil, nil, nil, err
	}
	name, err := windows.UTF16PtrFromString(eventName)
	if err != nil {
		return nil, nil, nil, err
	}
	event, err := windows.OpenEvent(windows.EVENT_MODIFY_STATE, false, name)
	if err != nil {
		return nil, nil, nil, err
	}
	abortName, err := windows.UTF16PtrFromString(eventName + "-abort")
	if err != nil {
		windows.CloseHandle(event)
		return nil, nil, nil, err
	}
	abort, err := windows.OpenEvent(windows.SYNCHRONIZE, false, abortName)
	if err != nil {
		windows.CloseHandle(event)
		return nil, nil, nil, err
	}
	latch := &elevationLatch{}
	done, exited := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(exited)
		for latch.state.Load() == elevationWorking {
			select {
			case <-done:
				return
			default:
			}
			status, waitErr := windows.WaitForSingleObject(abort, 250)
			select {
			case <-done:
				return
			default:
			}
			if waitErr != nil {
				if latch.abort() {
					os.Exit(2)
				}
				return
			}
			if status == windows.WAIT_OBJECT_0 {
				if latch.abort() {
					os.Exit(2)
				}
				return
			}
		}
	}()
	var once sync.Once
	release := func() {
		once.Do(func() { close(done); <-exited; windows.CloseHandle(abort); windows.CloseHandle(event) })
	}
	return func() error { return latch.ready(func() error { return windows.SetEvent(event) }) }, latch.working, release, nil
}
