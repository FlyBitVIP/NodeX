//go:build darwin && !ios

package coreadapter

import (
	"time"

	"nodex/core-adapter/internal/mactun"
)

func platformSystemProxySupported() bool { return true }

func (e *Engine) setPlatformProxyLocked(enabled bool, port int) error {
	// 端口变更时内核先停止旧监听再重建，重复开关不应抢占已有会话。
	if e.systemProxySession != nil {
		if enabled {
			return nil
		}
		if err := e.systemProxySession.Close(); err != nil {
			return failure("SYSTEM_PROXY_FAILED", "无法恢复系统代理："+err.Error(), true)
		}
		e.systemProxySession = nil
		return nil
	}
	if !enabled {
		return nil
	}
	if port <= 0 || port > 65535 {
		return failure("SYSTEM_PROXY_PORT_DISABLED", "系统代理需要有效的 Mixed 或 HTTP 端口", false)
	}
	conn, err := connectMacHelper()
	if err != nil {
		return failure("SYSTEM_PROXY_FAILED", err.Error(), true)
	}
	session, err := mactun.StartProxy(conn, uint16(port))
	if err != nil {
		return failure("SYSTEM_PROXY_FAILED", err.Error(), true)
	}
	e.systemProxySession = session
	go e.watchMacProxy(session)
	return nil
}

func (e *Engine) watchMacProxy(session *mactun.ProxySession) {
	<-session.Done()
	e.mu.Lock()
	// 正常关闭或快速重连时旧会话不能影响新会话，更不能关闭另一条控制连接上的 TUN。
	if e.systemProxySession != session {
		e.mu.Unlock()
		return
	}
	e.systemProxySession = nil
	e.systemProxy = false
	e.lastError = "系统代理助手意外断开，请检查系统代理设置后重新连接"
	e.appendLog("error", e.lastError)
	e.mu.Unlock()

	// 助手被强制终止时不会收到宿主 EOF。只唤醒已安装的服务一次，让它在启动时
	// 恢复备份。仅等待版本握手，不发设置指令、不请求提权、不干预已重连的会话。
	if conn, err := dialMacHelper(); err == nil {
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, _ = mactun.ReadHello(conn)
	}
}
