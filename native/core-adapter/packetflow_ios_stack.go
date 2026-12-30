//go:build with_gvisor

package coreadapter

import (
	"fmt"

	"github.com/metacubex/gvisor/pkg/tcpip"
	"github.com/metacubex/gvisor/pkg/tcpip/stack"
	"github.com/metacubex/gvisor/pkg/tcpip/transport/icmp"
	"github.com/metacubex/gvisor/pkg/tcpip/transport/tcp"
	"github.com/metacubex/gvisor/pkg/tcpip/transport/udp"
	tun "github.com/metacubex/sing-tun"
)

// PacketFlow 批量交付 ACK 时，隧道向应用发送下载数据可能先耗尽 20 KiB 的上限。
// 保留初始值和接收上限。多条连接同时恢复发送时，满队列会直接丢弃新包，
// 因此为整台设备保留 16 批的突发空间。仍然有包就发送，不等待凑满一批。
const (
	iosPacketSendMax   = 64 * 1024
	iosPacketQueueSize = 16 * packetBatchCount
)

// sing-tun 的 GVisor.Start 不暴露协议栈选项。沿用它的网卡、过滤器和各协议
// 转发器，在接收首个连接前设置上限。仅由 iOS 启用，可在其他平台注入报文测试。
type iosPacketStack struct {
	options tun.StackOptions
	link    *tun.LinkEndpointFilter
	ip      *stack.Stack
}

func (s *iosPacketStack) Start() error {
	o := s.options
	device, ok := o.Tun.(tun.GVisorTun)
	cfg := o.TunOptions
	if !ok || len(cfg.Inet4Address) == 0 || len(cfg.Inet6Address) == 0 {
		return fmt.Errorf("PacketFlow 缺少虚拟网卡或隧道地址")
	}
	ep, nic, err := device.NewEndpoint()
	if err != nil {
		return err
	}
	s.link = &tun.LinkEndpointFilter{LinkEndpoint: ep, BroadcastAddress: tun.BroadcastAddr(cfg.Inet4Address), Writer: device}
	ip, err := tun.NewGVisorStackWithOptions(s.link, nic)
	if err != nil {
		return err
	}
	s.ip = ip
	var send tcpip.TCPSendBufferSizeRangeOption
	if e := ip.TransportProtocolOption(tcp.ProtocolNumber, &send); e != nil {
		return fmt.Errorf("读取 PacketFlow TCP 发送缓冲区失败：%s", e)
	}
	send.Max = max(send.Max, iosPacketSendMax)
	if e := ip.SetTransportProtocolOption(tcp.ProtocolNumber, &send); e != nil {
		return fmt.Errorf("设置 PacketFlow TCP 发送缓冲区失败：%s", e)
	}
	forwardTCP := tun.NewTCPForwarderWithLoopback(o.Context, ip, o.Handler, cfg.Inet4LoopbackAddress, cfg.Inet6LoopbackAddress, device)
	forwardUDP := tun.NewUDPForwarder(o.Context, ip, o.Handler)
	forwardICMP := tun.NewICMPForwarder(o.Context, ip, cfg.Inet4Address[0].Addr(), cfg.Inet6Address[0].Addr(), o.Handler, o.ICMPTimeout)
	ip.SetTransportProtocolHandler(tcp.ProtocolNumber, forwardTCP.HandlePacket)
	ip.SetTransportProtocolHandler(udp.ProtocolNumber, forwardUDP.HandlePacket)
	ip.SetTransportProtocolHandler(icmp.ProtocolNumber4, forwardICMP.HandlePacket)
	ip.SetTransportProtocolHandler(icmp.ProtocolNumber6, forwardICMP.HandlePacket)
	return nil
}

func (s *iosPacketStack) Close() error {
	if s.ip != nil {
		s.link.Attach(nil)
		s.ip.Close()
		for _, ep := range s.ip.CleanupEndpoints() {
			ep.Abort()
		}
	}
	return nil
}
