package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/netip"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/dialer"
	C "github.com/metacubex/mihomo/constant"
)

// physicalDNSv6 只交给系统 DNS 的内部解析器，不注册到用户可选的出站列表。
// 禁用 IPv6 业务流量时，物理网络仍可能只提供 IPv6 DNS，A 记录也要经过它。
// 将权限绑定到当前物理 DNS 的完整地址（含接口作用域和端口），不全局放开 DIRECT。
type physicalDNSv6 struct {
	*outbound.Direct
	upstream netip.AddrPort
}

func newPhysicalDNSv6(upstream netip.AddrPort) *physicalDNSv6 {
	return &physicalDNSv6{Direct: outbound.NewDirect(), upstream: upstream}
}

func (d *physicalDNSv6) checkTarget(m *C.Metadata) error {
	if m == nil || m.Type != C.INNER || m.Host != "" || m.AddrPort() != d.upstream {
		return errors.New("物理 DNS 仅允许内核访问当前系统上游")
	}
	return nil
}

func (d *physicalDNSv6) ResolveUDP(_ context.Context, m *C.Metadata) error {
	return d.checkTarget(m)
}

func (d *physicalDNSv6) ListenPacketContext(ctx context.Context, m *C.Metadata) (C.PacketConn, error) {
	if err := d.checkTarget(m); err != nil {
		return nil, err
	}
	// 沿用 Mihomo 的接口绑定、路由标记和 Android VpnService.protect。
	pc, err := dialer.ListenPacket(ctx, "udp6", "", d.upstream)
	if err != nil {
		return nil, err
	}
	return outbound.NewPacketConn(pc, d), nil
}

func (d *physicalDNSv6) DialContext(ctx context.Context, m *C.Metadata) (C.Conn, error) {
	if err := d.checkTarget(m); err != nil {
		return nil, err
	}
	// UDP 应答被截断时内核会重试 TCP。直接拨已确认的数字地址，避免再次进入
	// 受业务地址族限制的解析器。ICMPControl 返回共用的底层网卡及 protect 控制函数。
	socket := net.Dialer{Control: dialer.ICMPControl(d.upstream.Addr())}
	conn, err := socket.DialContext(ctx, "tcp6", d.upstream.String())
	if err != nil {
		return nil, err
	}
	return outbound.NewConn(conn, d), nil
}
