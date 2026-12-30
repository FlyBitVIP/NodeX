package coreadapter

import (
	"net"

	N "github.com/metacubex/mihomo/common/net"
	"github.com/metacubex/mihomo/component/proxydialer"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/tunnel"
)

// sing_tun.New 虽然只声明接收 C.Tunnel，初始化时还会断言 P.Tunnel。
// 包装真实隧道时保留拨号、代理集和规则集接口，让编译器同时检查内核和包装层。
type tunBackend interface {
	proxydialer.Tunnel
	P.Tunnel
}

// 所有系统虚拟网卡都通过 sing 的 TUN 入站交付数据。只在这个边界调整
// UDP 会话键，不干预系统代理、SOCKS 关联、TCP 拨号或订阅中的规则顺序。
func (e *Engine) tunRouter() tunBackend {
	return tunPacketRouter{tunBackend: tunnel.Tunnel, engine: e}
}

type tunPacketRouter struct {
	tunBackend
	engine *Engine
}

type tunDestinationPacket struct {
	C.UDPPacket
	source net.Addr
}

func (p *tunDestinationPacket) LocalAddr() net.Addr { return p.source }

// 同一个 UDP 源端口访问多个 Fake IP 时，Mihomo 默认只按源地址建一次会话。
// 不同域名既会共用首个出口，又可能在解析到同一 CDN 地址时还原成错误的 Fake IP。
// HTTP/3 常用的 UDP 443 在真实 IP 模式下也要按目标分流，其他真实 IP 流量
// 仍可复用源端口。与 sing 入站一样，用 CustomAddr 保留原地址及回写逻辑。
func (t tunPacketRouter) HandleUDPPacket(packet C.UDPPacket, m *C.Metadata) {
	// 切换订阅不一定重建网卡，按包读取当前配置对应的地址池快照。
	scope := t.engine.dnsScope.Load()
	fake := scope != nil && scope.mapper != nil && scope.mapper.IsFakeIP(m.DstIP)
	if m.DstIP.IsValid() && (m.DstPort == 443 || fake) {
		src := packet.LocalAddr()
		key := src.String() + "|" + m.AddrPort().String()
		packet = &tunDestinationPacket{packet, N.NewCustomAddr(src.Network(), key, src)}
	}
	t.tunBackend.HandleUDPPacket(packet, m)
}
