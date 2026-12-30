package statistic

import (
	"context"
	"time"
)

type nodexUDPReleaseKey struct{}

// NodexWithUDPRelease 将本次业务 UDP 映射的清理通知交给实际参与拨号的组。
func NodexWithUDPRelease(ctx context.Context, done <-chan struct{}) context.Context {
	return context.WithValue(ctx, nodexUDPReleaseKey{}, done)
}

func NodexUDPRelease(ctx context.Context) <-chan struct{} {
	done, _ := ctx.Value(nodexUDPReleaseKey{}).(<-chan struct{})
	return done
}

// NodexWaitForUDPRelease 等待旧 NAT 项和本地回写映射释放，再允许调用方
// 复用同一源端口。整次操作共用一个等待上限，避免异常协议阻塞控制操作。
func NodexWaitForUDPRelease(pending []<-chan struct{}) {
	if len(pending) == 0 {
		return
	}
	deadline := time.NewTimer(250 * time.Millisecond)
	defer deadline.Stop()
	for _, done := range pending {
		select {
		case <-done:
		case <-deadline.C:
			return
		}
	}
}
