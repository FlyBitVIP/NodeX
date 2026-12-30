package coreadapter

import (
	"context"
	"errors"

	"golang.org/x/sys/windows"
)

type mitmOwnerLease struct {
	process windows.Handle
	stopped windows.Handle
}

func acquireMitmOwnerLease(pid uint32) (*mitmOwnerLease, error) {
	// 独立 corehost 测试通道可以没有图形宿主。正式 Windows 桥接总会填入自身 PID。
	if pid == 0 {
		return nil, nil
	}
	process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return nil, err
	}
	event, err := windows.WaitForSingleObject(process, 0)
	if err != nil || event != uint32(windows.WAIT_TIMEOUT) {
		_ = windows.CloseHandle(process)
		return nil, errors.New("桌面客户端已退出")
	}
	stopped, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(process)
		return nil, err
	}
	return &mitmOwnerLease{process: process, stopped: stopped}, nil
}

func (lease *mitmOwnerLease) close() {
	if lease == nil {
		return
	}
	_ = windows.CloseHandle(lease.process)
	_ = windows.CloseHandle(lease.stopped)
}

func (lease *mitmOwnerLease) watch(ctx context.Context, onExit func()) {
	if lease == nil {
		return
	}
	signalDone := make(chan struct{})
	stopSignal := context.AfterFunc(ctx, func() {
		_ = windows.SetEvent(lease.stopped)
		close(signalDone)
	})
	go func() {
		// 等待进程句柄，避免轮询时间窗口或 PID 复用让调试监听继续运行。
		event, err := windows.WaitForMultipleObjects([]windows.Handle{lease.process, lease.stopped}, false, windows.INFINITE)
		if !stopSignal() {
			<-signalDone // 等待可能并发的 SetEvent，随后才可释放句柄。
		}
		lease.close()
		if err != nil || event != windows.WAIT_OBJECT_0+1 {
			onExit()
		}
	}()
}
