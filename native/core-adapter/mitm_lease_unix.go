//go:build darwin || ios || linux || android

package coreadapter

import (
	"context"
	"errors"
)

type mitmOwnerLease struct{}

// 苹果与 Android 使用应用进程内的监听，Linux 核心随宿主私有管道关闭而退出。
func acquireMitmOwnerLease(pid uint32) (*mitmOwnerLease, error) {
	if pid != 0 {
		return nil, errors.New("平台不使用 PID 调试租约")
	}
	return nil, nil
}

func (*mitmOwnerLease) close()                        {}
func (*mitmOwnerLease) watch(context.Context, func()) {}
