package coreadapter

import (
	"context"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"

	C "github.com/metacubex/mihomo/constant"
)

type onlineDiagnosticQUICProxy struct {
	C.Proxy
	wire *diagnosisQUICDialer
}

func (p *onlineDiagnosticQUICProxy) diagnosisQUICPeer(connected bool) string {
	return p.wire.diagnosisQUICPeer(connected)
}

// 共享会话缺少独立的 UDP 握手记录，无法通过流地址推断本次握手的对端。
func observedQUICHandshakePeer(proxy C.Proxy, connected bool) string {
	if observed, ok := proxy.(interface{ diagnosisQUICPeer(bool) string }); ok {
		return observed.diagnosisQUICPeer(connected)
	}
	return ""
}

// Mihomo 可以并发拨多个 UDP 地址。每个 socket 独立核对实际收发对端，只有
// 协议返回了可用流或明确的 TLS 错误才用于握手归属。此拨号器只属于一次全新诊断。
type diagnosisQUICDialer struct {
	C.Dialer
	mu      sync.Mutex
	closed  bool
	sockets []*diagnosisQUICSocket
}

// 此处只回收本次独立诊断的 UDP 套接字。TUIC 的适配器 Close 不会回收
// 会话池中的连接，单独关闭测试流仍会让 QUIC 保活占用本地端口。
func (d *diagnosisQUICDialer) close() {
	d.mu.Lock()
	d.closed = true
	sockets := d.sockets
	d.sockets = nil
	d.mu.Unlock()
	for _, socket := range sockets {
		_ = socket.Close()
	}
}

func (d *diagnosisQUICDialer) ListenPacket(ctx context.Context, network, address string, remote netip.AddrPort) (net.PacketConn, error) {
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return nil, net.ErrClosed
	}
	pc, err := d.Dialer.ListenPacket(ctx, network, address, remote)
	if err != nil {
		return nil, err
	}
	socket := &diagnosisQUICSocket{PacketConn: pc, remote: netip.AddrPortFrom(remote.Addr().Unmap(), remote.Port())}
	d.mu.Lock()
	// 诊断结束前启动的并发拨号可能在诊断结束后才取得 socket，仍需记录该路径。
	if d.closed {
		d.mu.Unlock()
		_ = socket.Close()
		return nil, net.ErrClosed
	}
	d.sockets = append(d.sockets, socket)
	d.mu.Unlock()
	// 批量读写和原始读写也要记录对端归属，同时保留 QUIC 的缓冲区调节能力。
	if buffers, ok := pc.(udpSocketBuffers); ok {
		return struct {
			*diagnosisQUICSocket
			udpSocketBuffers
		}{socket, buffers}, nil
	}
	return socket, nil
}

type udpSocketBuffers interface {
	SetReadBuffer(int) error
	SetWriteBuffer(int) error
}

func (d *diagnosisQUICDialer) diagnosisQUICPeer(connected bool) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	var peer netip.AddrPort
	for _, socket := range d.sockets {
		if !socket.sent.Load() || !socket.replied.Load() || connected && socket.closed.Load() {
			continue
		}
		if peer.IsValid() && peer != socket.remote {
			// 多个不同对端仍符合条件，协议结果没有提供足够信息将其归给某一个 IP。
			return ""
		}
		peer = socket.remote
	}
	if !peer.IsValid() {
		return ""
	}
	return peer.String()
}

type diagnosisQUICSocket struct {
	net.PacketConn
	remote    netip.AddrPort
	sent      atomic.Bool
	replied   atomic.Bool
	closed    atomic.Bool
	closeOnce sync.Once
	closeErr  error
}

func (s *diagnosisQUICSocket) matches(addr net.Addr) bool {
	peer, ok := addr.(*net.UDPAddr)
	if !ok {
		return false
	}
	ip := peer.AddrPort()
	return netip.AddrPortFrom(ip.Addr().Unmap(), ip.Port()) == s.remote
}

func (s *diagnosisQUICSocket) ReadFrom(b []byte) (int, net.Addr, error) {
	n, peer, err := s.PacketConn.ReadFrom(b)
	if n > 0 && !s.replied.Load() && s.matches(peer) {
		s.replied.Store(true)
	}
	return n, peer, err
}

func (s *diagnosisQUICSocket) WriteTo(b []byte, peer net.Addr) (int, error) {
	n, err := s.PacketConn.WriteTo(b, peer)
	if n > 0 && !s.sent.Load() && s.matches(peer) {
		s.sent.Store(true)
	}
	return n, err
}

func (s *diagnosisQUICSocket) Close() error {
	// QUIC 传输层和诊断结束清理可能同时关闭，等待同一次底层关闭完成。
	s.closeOnce.Do(func() {
		s.closed.Store(true)
		s.closeErr = s.PacketConn.Close()
	})
	return s.closeErr
}
