package coreadapter

import (
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// Android VpnService 和 Apple NetworkExtension 都必须立即交还系统隧道。
// 调用方已持有 e.mu，且已等候上一轮连接清理结束。主动重启仍走普通的忙碌保护，
// 避免因用户改配置或切换订阅而提前拆掉现有连接。
func (e *Engine) stopMobileSessionLocked() error {
	if e.resourceUpdates == 0 {
		return e.stopLocked()
	}
	// 内核停止后仍允许离线下载地理库，此时内核不进入关闭流程。
	if e.state == "stopped" || e.state == "stopping" {
		return nil
	}

	// 更新在锁外使用 Provider，不能提前销毁它。先停止接收新流量，并让现有
	// 启动保护拒绝抢占。最后一个更新在同一把锁内完成清理，不留下跨会话重试。
	e.state = "stopping"
	tunnel.OnInnerLoading()
	tunnel.NodexStopPending()
	_ = stopTun()
	e.cancelPreviewsLocked()
	e.stopGeoSchedulerLocked()
	e.stopDNSWatcherLocked()
	e.stopDNSListenerLocked()
	e.stopMixedLocked()
	// 主动断开时仅保留进行中的内核资源请求所需的连接，终止本地代理会话，
	// 并在系统可能回收扩展前保存流量统计。
	statistic.DefaultManager.Range(func(c statistic.Tracker) bool {
		if info := c.Info(); info == nil || info.Metadata == nil || info.Metadata.Type != C.INNER {
			_ = c.Close()
		}
		return true
	})
	e.stopTrafficLocked()
	return nil
}
