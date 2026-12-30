package coreadapter

import (
	"context"
	"net"
	"runtime"
	"slices"
	"strings"
	"time"

	mdns "github.com/metacubex/mihomo/dns"
	"github.com/metacubex/sing-tun"
	"github.com/metacubex/sing/common/logger"
)

// 全部状态由 Engine.mu 保护。读系统配置只发生在冷启动、换网或刷新到期时，
// 并发查询和日志只读已发布的不可变快照，不在 DNS 热路径访问文件或网卡。
type physicalDNSState struct {
	next     time.Time
	retry    time.Duration
	listen   string
	reason   string
	link     string
	revision uint64
	cancel   context.CancelFunc
	events   chan struct{}
}

func (s *physicalDNSState) schedule(now time.Time, available bool) {
	if available {
		s.retry = 0
		s.next = now.Add(30 * time.Second)
		return
	}
	s.retry = min(8*time.Second, max(time.Second, 2*s.retry))
	s.next = now.Add(s.retry)
}

func (e *Engine) installSystemDNSLocked(listen string) {
	// Android 的物理 DNS 由 ConnectivityManager 发布，其他宿主在启用 TUN 前读取。
	e.readSystemDNSLocked(time.Now(), listen, true, false)
	mdns.NodexSetSystemDNS(physicalNameservers(e.systemDNS), e.networkDNS.reason)
}

func (e *Engine) readSystemDNSLocked(now time.Time, listen string, force, live bool) {
	s := &e.networkDNS
	if runtime.GOOS == "android" || !force && s.listen == listen && now.Before(s.next) {
		return
	}
	addresses, reason := nativeSystemDNS()
	values := normalizePhysicalDNS(addresses, listen)
	link := physicalLinkID()
	changed := link != s.link
	s.listen, s.link = listen, link
	// Apple 启用隧道之后系统有时仅返回本应用的 DNS。只允许在同一物理链路
	// 复用启用前的快照，切换网络后须重新获取物理 DNS。
	if (live || e.current != nil) && !changed && len(values) == 0 && len(e.systemDNS) > 0 && slices.Contains(addresses, "198.18.0.2") &&
		(runtime.GOOS == "ios" || runtime.GOOS == "darwin") {
		s.schedule(now, false)
		return
	}
	s.schedule(now, len(values) > 0)
	if !live && !force && len(values) > 0 {
		// 停核时没有常驻监听。只合并同一轮测速的密集读取，防止下一次测速
		// 在切换网络后沿用上一轮的物理上游。读取失败仍按原计划退避。
		s.next = now.Add(time.Second)
	}
	if len(values) == 0 && reason == "" {
		reason = "当前网络没有可用的系统 DNS"
		if len(addresses) > 0 {
			reason = "系统 DNS 仅返回隧道自身或不可用地址"
		}
	}
	if changed || !slices.Equal(e.systemDNS, values) || reason != s.reason {
		e.replaceSystemDNSLocked(values, reason, live)
	}
}

// 局域网经常使用相同的网关 DNS。地址相同也要区分 Wi-Fi、蜂窝和不同的网卡地址。
// 排除虚拟隧道，避免把启动本应用造成的路由事件误判为切网。
func physicalLinkID() string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	var links []string
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || strings.HasPrefix(iface.Name, "utun") {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			if ip, ok := addr.(*net.IPNet); ok && ip.IP.IsGlobalUnicast() && ip.IP.String() != "198.18.0.1" && ip.IP.String() != "fdfe:dcba:9876::1" {
				links = append(links, iface.Name+"/"+ip.String())
			}
		}
	}
	slices.Sort(links)
	return strings.Join(links, ",")
}

func (e *Engine) replaceSystemDNSLocked(values []string, reason string, live bool) {
	e.previewConfig.invalidateBatches()
	e.networkDNS.revision++
	e.systemDNS, e.networkDNS.reason = values, reason
	if !live {
		return
	}
	// 内核用网络代次隔离 TTL 和请求合并，入口另有独立的多地址缓存。
	// 不重新 Apply，不碰用户规则、节点选择、连接或主配置。
	mdns.NodexSetSystemDNS(physicalNameservers(values), reason)
	if refs := e.entryReferences.Load(); refs != nil {
		// 历史记录保留既有的核对结果，新查询不复用旧网络的核对任务。
		refs.mu.Lock()
		clear(refs.rows)
		refs.mu.Unlock()
	}
	if scope := e.dnsScope.Load(); scope != nil && scope.entry != nil {
		scope.entry.update(e.current, scope.mapper, values)
	}
}

func (e *Engine) stopDNSWatcherLocked() {
	s := &e.networkDNS
	if s.cancel != nil {
		s.cancel()
		s.cancel, s.events = nil, nil
	}
	s.next = time.Time{}
}

func (e *Engine) startDNSWatcherLocked() {
	if runtime.GOOS == "android" || e.networkDNS.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	events := make(chan struct{}, 1)
	e.networkDNS.cancel, e.networkDNS.events = cancel, events
	go e.watchPhysicalDNS(ctx, events, time.Until(e.networkDNS.next))
}

// 回调只发信号，避免路由线程和内核启停互相等待。即使系统不提供通知，
// 定时刷新也能发现只修改了 DNS、并未更换网络的情况。
func (e *Engine) watchPhysicalDNS(ctx context.Context, events chan struct{}, delay time.Duration) {
	if runtime.GOOS == "windows" || runtime.GOOS == "linux" {
		if monitor, err := tun.NewNetworkUpdateMonitor(logger.NOP()); err == nil {
			monitor.RegisterCallback(func() {
				select {
				case events <- struct{}{}:
				default:
				}
			})
			if err := monitor.Start(); err == nil {
				defer monitor.Close()
			} else if runtime.GOOS == "linux" {
				// 路由与链路分两步订阅，第二步失败也要释放第一步的订阅。
				_ = monitor.Close()
			}
		}
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-events:
			// 同一张网卡的地址、网关和 DNS 事件常连续到达，合并后读最终结果。
			timer.Reset(200 * time.Millisecond)
			continue
		case <-timer.C:
		}
		e.mu.Lock()
		if ctx.Err() != nil || e.state != "running" || e.networkDNS.events != events {
			e.mu.Unlock()
			return
		}
		e.readSystemDNSLocked(time.Now(), e.networkDNS.listen, true, true)
		timer.Reset(time.Until(e.networkDNS.next))
		e.mu.Unlock()
	}
}
