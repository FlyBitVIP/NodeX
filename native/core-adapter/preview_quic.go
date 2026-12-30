package coreadapter

import (
	"context"
	"maps"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/dialer"
	C "github.com/metacubex/mihomo/constant"
)

// 普通静态 QUIC 节点先由本次私有 DNS 解析，再固定每次临时 adapter 的实际入口。
// 保留协议、TLS/SNI、鉴权和目标地址；不借用或安装已停止核心的 DNS/hosts。
func previewQUICURLTest(ctx context.Context, route previewRoute, address string, unified bool) (uint16, error) {
	started := time.Now()
	addresses, err := previewQUICAddresses(ctx, route.entry, route.network, route.lookup)
	if err != nil {
		return 0, err
	}
	return racePreviewQUIC(ctx, addresses, func(ctx context.Context, ip netip.Addr) (uint16, error) {
		value, err := previewQUICCandidate(ctx, route, ip, address, unified)
		if err == nil && !unified {
			// 总延迟到实际成功的候选返回为止，不能把其他候选的取消/回收计入。
			value = uint16(max(1, time.Since(started).Milliseconds()))
		}
		return value, err
	})
}

func previewQUICAddresses(ctx context.Context, node map[string]any, network string, lookup previewLookup) ([]netip.Addr, error) {
	server := node["server"].(string)
	entry := server
	if node["type"] == "tuic" && nonemptyPreviewValue(node["ip"]) {
		ip, ok := node["ip"].(string)
		if !ok {
			return nil, failure("INVALID_CONFIG", "TUIC ip 必须为字面 IP", false)
		}
		if _, err := netip.ParseAddr(ip); err != nil {
			return nil, failure("PREVIEW_UNSUPPORTED", "独立测速暂不处理 TUIC ip 字段的额外域名解析", false)
		}
		entry = ip
	}
	var ips []netip.Addr
	if ip, err := netip.ParseAddr(entry); err == nil {
		ips = []netip.Addr{ip.Unmap()}
	} else {
		if lookup == nil {
			return nil, failure("PREVIEW_UNSUPPORTED", "缺少独立节点入口解析器", false)
		}
		family := "ip"
		if network == "tcp4" {
			family = "ip4"
		} else if network == "tcp6" {
			family = "ip6"
		}
		var err error
		ips, err = lookup(ctx, family, entry)
		if err != nil {
			return nil, err
		}
	}
	seen := map[netip.Addr]bool{}
	addresses := make([]netip.Addr, 0, len(ips))
	for _, ip := range ips {
		ip = ip.Unmap()
		if (network == "tcp4" && !ip.Is4()) || (network == "tcp6" && !ip.Is6()) || seen[ip] {
			continue
		}
		seen[ip] = true
		addresses = append(addresses, ip)
	}
	if len(addresses) == 0 {
		return nil, &net.DNSError{Name: entry, Err: "独立入口解析未提供可用地址", IsNotFound: true}
	}
	prefer6 := addresses[0].Is6()
	if network == "tcp4-prefer" || network == "tcp6-prefer" {
		prefer6 = network == "tcp6-prefer"
	}
	first, other := []netip.Addr{}, []netip.Addr{}
	for _, ip := range addresses {
		if ip.Is6() == prefer6 {
			first = append(first, ip)
		} else {
			other = append(other, ip)
		}
	}
	addresses = make([]netip.Addr, 0, len(ips))
	for len(first)+len(other) > 0 {
		if len(first) > 0 {
			addresses, first = append(addresses, first[0]), first[1:]
		}
		if len(other) > 0 {
			addresses, other = append(addresses, other[0]), other[1:]
		}
	}
	return addresses, nil
}

// QUIC 需要收到服务端应答才能判断可用。按双栈次序错开发起，在预算的一半内给每个
// 地址握手机会；两条 UDP 路径同时静默时也能继续尝试。结束前收回其余握手及套接字。
func racePreviewQUIC[T any](ctx context.Context, addresses []netip.Addr, attempt func(context.Context, netip.Addr) (T, error)) (T, error) {
	work, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	defer func() { cancel(); workers.Wait() }()
	type result struct {
		value T
		err   error
	}
	results := make(chan result, len(addresses))
	next, active := 0, 0
	launch := func() {
		ip := addresses[next]
		next++
		active++
		workers.Add(1)
		go func() {
			defer workers.Done()
			var value T
			var err error
			defer func() {
				if recovered := recover(); recovered != nil {
					err = failure("PREVIEW_UNSUPPORTED", "QUIC 协议构造发生内部异常，本节点未完成测速", false)
				}
				select {
				case results <- result{value, err}:
				case <-work.Done():
				}
			}()
			value, err = attempt(work, ip)
		}()
	}
	launch()
	interval := 300 * time.Millisecond
	if deadline, ok := ctx.Deadline(); ok && len(addresses) > 1 {
		interval = min(interval, max(time.Millisecond, time.Until(deadline)/time.Duration(2*(len(addresses)-1))))
	}
	fallback := time.NewTicker(interval)
	defer fallback.Stop()
	var last error
	var lastValue T
	for active > 0 {
		select {
		case <-ctx.Done():
			return lastValue, ctx.Err()
		case <-fallback.C:
			if next < len(addresses) {
				launch()
			}
			if next == len(addresses) {
				fallback.Stop()
			}
		case result := <-results:
			active--
			if result.err == nil {
				return result.value, nil
			}
			last, lastValue = result.err, result.value
			if next < len(addresses) {
				launch()
			}
		}
	}
	return lastValue, last
}

// 官方 QUIC adapter 会对交给它的地址再执行一次进程级解析，即使传入字面 IPv6，
// 上一次运行留下的 DisableIPv6 或 IP4P 也会改变结果。API PacketDialer 是官方
// 适配器仅接触本地协议对端，系统 UDP 套接字直接连接订阅中解析出的实际入口。
// 内部标识不参与拨号，不发布到 DNS，也不写入配置。
var previewQUICPeerIP = netip.AddrFrom4([4]byte{127, 0, 0, 1})

func previewQUICCandidate(ctx context.Context, route previewRoute, ip netip.Addr, address string, unified bool) (uint16, error) {
	entry, closeCandidate, err := newPreviewQUICCandidate(ctx, route.entry, ip, nil)
	if err != nil {
		return 0, err
	}
	defer closeCandidate()
	proxy, release, err := route.openExit(entry)
	if err != nil {
		return 0, failure("INVALID_CONFIG", "无法通过 QUIC 入口建立后续链路", false)
	}
	defer release()
	return previewURLTest(ctx, proxy, address, unified)
}

func newPreviewQUICCandidate(ctx context.Context, source map[string]any, ip netip.Addr, live *previewUDPTrace) (C.Proxy, func(), error) {
	node := maps.Clone(source)
	if node["type"] == "tuic" {
		node["ip"] = previewQUICPeerIP.String()
	} else {
		if !nonemptyPreviewValue(node["sni"]) {
			node["sni"] = node["server"]
		}
		node["server"] = previewQUICPeerIP.String()
	}
	node["ip-version"] = "ipv4" // 实际 socket 的地址族已由订阅和此次 DNS 查询决定。
	d := &previewDialer{ctx: ctx, quicTarget: netip.AddrPortFrom(ip, uint16(node["port"].(int))), connections: map[*previewConn]struct{}{}, quicTrace: live}
	stop := context.AfterFunc(ctx, d.close)
	proxy, err := adapter.ParseProxy(node, adapter.WithDialerForAPI(d))
	if err != nil {
		stop()
		d.close()
		return nil, nil, failure("INVALID_CONFIG", "QUIC 节点未通过 Mihomo 协议解析", false)
	}
	return proxy, func() { stop(); d.close(); _ = proxy.Close() }, nil
}

// 每个候选地址各自持有已连接的 UDP socket。内核过滤其他源的报文，关闭或
// 取消请求即释放临时端口；这一通路没有本地转发服务或额外的收发协程。
func (d *previewDialer) ListenPacket(ctx context.Context, network, address string, remote netip.AddrPort) (net.PacketConn, error) {
	if !d.quicTarget.IsValid() || d.quicTarget.Port() == 0 || d.quicTarget.Addr().IsUnspecified() ||
		remote != netip.AddrPortFrom(previewQUICPeerIP, d.quicTarget.Port()) || (network != "udp" && network != "udp4") || address != "" {
		return nil, failure("PREVIEW_UNSUPPORTED", "独立测速不允许额外 UDP 目的地或入站监听", false)
	}
	if ctx.Err() != nil || d.ctx.Err() != nil {
		return nil, context.Canceled
	}
	socket, err := (&net.Dialer{Control: dialer.DefaultSocketHook}).DialContext(ctx, "udp", d.quicTarget.String())
	if err != nil {
		return nil, err
	}
	if d.quicTrace != nil {
		d.quicTrace.run.note("entry_connect", "running", "已建立本地 UDP 套接字，等待入口返回首个数据报", nil)
	}
	// net.Dialer 对 UDP 网络返回 *net.UDPConn；仅暴露调整缓冲区所需的接口。
	tracked := &previewPacketConn{connectedPreviewUDP: socket.(*net.UDPConn), peer: net.UDPAddrFromAddrPort(remote), owner: d}
	d.mu.Lock()
	if d.closed || d.ctx.Err() != nil {
		d.mu.Unlock()
		_ = socket.Close()
		return nil, context.Canceled
	}
	if d.packets == nil {
		d.packets = map[*previewPacketConn]struct{}{}
	}
	d.packets[tracked] = struct{}{}
	d.mu.Unlock()
	return tracked, nil
}

type connectedPreviewUDP interface {
	net.Conn
	udpSocketBuffers
}

type previewUDPTrace struct {
	run      *diagnosisRun
	now      func() time.Time
	response func(sentAt, receivedAt time.Time)
	// 只有成功向该 UDP 候选发出数据报后才开始计算无应答等待时间。
	sentAt    atomic.Pointer[time.Time]
	replyPeer atomic.Pointer[netip.AddrPort]
}

// 只暴露普通 PacketConn 及缓冲区设置，确保 QUIC 和混淆包装的每个数据报都通过已连接的
// socket。不能暴露 UDPConn 的批量或原始写入 API，它们会绕过目的地检查。
type previewPacketConn struct {
	connectedPreviewUDP
	peer       *net.UDPAddr
	owner      *previewDialer
	once       sync.Once
	firstReply sync.Once
	firstSend  time.Time
	sendMu     sync.Mutex
	err        error
}

func (p *previewPacketConn) ReadFrom(buf []byte) (int, net.Addr, error) {
	n, err := p.Read(buf)
	if p.owner.quicTrace != nil && err == nil && n > 0 {
		receivedAt := p.owner.quicTrace.now()
		p.firstReply.Do(func() {
			trace := p.owner.quicTrace
			// 上层 QUIC 流使用内部占位地址。保存实际返回数据报的已连接 UDP socket 对端。
			peer := p.connectedPreviewUDP.RemoteAddr().(*net.UDPAddr).AddrPort()
			trace.replyPeer.Store(&peer)
			p.sendMu.Lock()
			started := p.firstSend
			p.sendMu.Unlock()
			var delay *int64
			if !started.IsZero() {
				ms := receivedAt.Sub(started).Milliseconds()
				delay = &ms
			}
			trace.response(started, receivedAt)
			trace.run.note("entry_connect", "ok", previewUDPReply, delay)
		})
	}
	return n, p.peer, err
}

func (p *previewPacketConn) WriteTo(buf []byte, addr net.Addr) (int, error) {
	peer, ok := addr.(*net.UDPAddr)
	if !ok || peer == nil || peer.AddrPort() != p.peer.AddrPort() {
		return 0, failure("PREVIEW_UNSUPPORTED", "独立测速拒绝向其他 UDP 对端发送数据", false)
	}
	if p.owner.quicTrace != nil {
		p.sendMu.Lock()
		if p.firstSend.IsZero() {
			p.firstSend = p.owner.quicTrace.now()
		}
		p.sendMu.Unlock()
		n, err := p.Write(buf)
		if n > 0 && p.owner.quicTrace.sentAt.Load() == nil {
			// firstSend 仅在第一次写入前赋值，向后续读取者发布不可变时刻。
			p.owner.quicTrace.sentAt.CompareAndSwap(nil, &p.firstSend)
		}
		return n, err
	}
	return p.Write(buf)
}

func (p *previewPacketConn) Close() error {
	p.once.Do(func() {
		p.err = p.connectedPreviewUDP.Close()
		p.owner.mu.Lock()
		delete(p.owner.packets, p)
		p.owner.mu.Unlock()
	})
	return p.err
}
