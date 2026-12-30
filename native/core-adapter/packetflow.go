//go:build with_gvisor

package coreadapter

import (
	"context"
	"errors"
	"io"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/metacubex/gvisor/pkg/buffer"
	"github.com/metacubex/gvisor/pkg/tcpip"
	"github.com/metacubex/gvisor/pkg/tcpip/header"
	"github.com/metacubex/gvisor/pkg/tcpip/link/channel"
	"github.com/metacubex/gvisor/pkg/tcpip/stack"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/listener/sing"
	"github.com/metacubex/mihomo/listener/sing_tun"
	"github.com/metacubex/mihomo/log"
	tun "github.com/metacubex/sing-tun"
)

// PacketWriter 位于原生扩展中，version 为 IP 版本 4/6，不是各系统不同的 AF 常量。
type PacketWriter interface {
	WritePacket(packet []byte, version int32) error
}

type packetDevice struct {
	endpoint       *channel.Endpoint
	writer         PacketWriter
	context        context.Context
	cancel         context.CancelFunc
	closed         atomic.Bool
	lastWriteError atomic.Int64
	closeOnce      sync.Once
	stack          tun.Stack
}

var activePacketDevice atomic.Pointer[packetDevice]
var packetLifecycle sync.Mutex

// StartPacketFlow 不读取任何系统私有 fd；系统路由和 DNS 由 NetworkExtension 设置。
func StartPacketFlow(writer PacketWriter) string {
	defaultEngine.mu.Lock()
	defer defaultEngine.mu.Unlock()
	if defaultEngine.state != "running" {
		return encodeReply(nil, failure("NOT_RUNNING", "请先启动内核", false))
	}
	if writer == nil {
		return encodeReply(nil, failure("INVALID_PACKET_FLOW", "缺少原生 PacketFlow 输出接口", false))
	}
	packetLifecycle.Lock()
	defer packetLifecycle.Unlock()
	if activePacketDevice.Load() != nil {
		return encodeReply(nil, failure("TUN_ALREADY_RUNNING", "已有 PacketFlow，拒绝替换活动连接", false))
	}
	device, err := newPacketDevice(writer)
	if err != nil {
		return encodeReply(nil, failure("PACKET_FLOW_START_FAILED", err.Error(), true))
	}
	activePacketDevice.Store(device)
	return encodeReply(map[string]bool{"tun": true}, nil)
}

func newPacketDevice(writer PacketWriter) (*packetDevice, error) {
	return defaultEngine.newPacketDeviceForPlatform(writer, useIOSPacketStack)
}

func (e *Engine) newPacketDeviceForPlatform(writer PacketWriter, ios bool) (*packetDevice, error) {
	ctx, cancel := context.WithCancel(context.Background())
	queueSize := 128
	if ios {
		queueSize = iosPacketQueueSize
	}
	d := &packetDevice{endpoint: channel.New(queueSize, 1500, ""), writer: writer, context: ctx, cancel: cancel}
	listener, err := sing.NewListenerHandler(sing.ListenerConfig{Tunnel: e.tunRouter(), Type: C.TUN})
	if err != nil {
		d.Close()
		return nil, err
	}
	addresses4 := []netip.Prefix{netip.MustParsePrefix("198.18.0.1/30")}
	addresses6 := []netip.Prefix{netip.MustParsePrefix(tunIPv6Address)}
	handler := &sing_tun.ListenerHandler{ListenerHandler: listener, Inet4Address: addresses4, Inet6Address: addresses6,
		DnsAddrPorts: []netip.AddrPort{netip.MustParseAddrPort("0.0.0.0:53"), netip.MustParseAddrPort("[::]:53")}}
	options := tun.StackOptions{Context: ctx, Tun: d,
		TunOptions: tun.Options{MTU: 1500, Inet4Address: addresses4, Inet6Address: addresses6},
		Handler:    handler, Logger: log.SingLogger, UDPTimeout: 5 * time.Minute, ICMPTimeout: 10 * time.Second}
	if ios {
		d.stack = &iosPacketStack{options: options}
	} else {
		d.stack, err = tun.NewStack("gvisor", options)
		if err != nil {
			d.Close()
			return nil, err
		}
	}
	if err := d.stack.Start(); err != nil {
		d.Close()
		return nil, err
	}
	go d.writeLoop()
	return d, nil
}

func (d *packetDevice) NewEndpoint() (stack.LinkEndpoint, stack.NICOptions, error) {
	return d.endpoint, stack.NICOptions{}, nil
}
func (d *packetDevice) Read(packet []byte) (int, error) {
	return 0, errors.New("PacketFlow 使用显式 IP 包注入")
}
func (d *packetDevice) Write(packet []byte) (int, error) {
	if d.closed.Load() {
		return 0, io.ErrClosedPipe
	}
	if len(packet) < 1 {
		return 0, errors.New("IP 包为空")
	}
	if err := d.writer.WritePacket(append([]byte(nil), packet...), int32(packet[0]>>4)); err != nil {
		return 0, err
	}
	return len(packet), nil
}
func (d *packetDevice) WritePacket(packet *stack.PacketBuffer) (int, error) {
	if d.closed.Load() {
		return 0, io.ErrClosedPipe
	}
	if packet.Size() == 0 {
		return 0, errors.New("IP 包为空")
	}
	data := appendPacketBytes(make([]byte, 0, packet.Size()), packet)
	if err := d.writer.WritePacket(data, int32(data[0]>>4)); err != nil {
		return 0, err
	}
	return len(data), nil
}
func (d *packetDevice) writeLoop() {
	batch, _ := d.writer.(packetBatchWriter)
	for {
		packet := d.endpoint.ReadContext(d.context)
		if packet == nil {
			return
		}
		err := d.writeReady(packet, batch)
		if err != nil {
			now := time.Now().UnixNano()
			previous := d.lastWriteError.Load()
			if now-previous > int64(3*time.Second) && d.lastWriteError.CompareAndSwap(previous, now) {
				defaultEngine.appendLog("error", "PacketFlow 原生写入失败，丢弃当前包并继续接收")
			}
		}
	}
}
func (d *packetDevice) Close() error {
	d.closeOnce.Do(func() {
		d.closed.Store(true)
		d.cancel()
		if d.stack != nil {
			_ = d.stack.Close()
		}
		d.endpoint.Close()
	})
	return nil
}

func (d *packetDevice) inject(packet []byte) bool {
	if d.closed.Load() || len(packet) < 20 || len(packet) > 65535 {
		return false
	}
	var protocol tcpip.NetworkProtocolNumber
	switch packet[0] >> 4 {
	case 4:
		if len(packet) < int(packet[0]&15)*4 || int(packet[0]&15) < 5 {
			return false
		}
		protocol = header.IPv4ProtocolNumber
	case 6:
		if len(packet) < 40 {
			return false
		}
		protocol = header.IPv6ProtocolNumber
	default:
		return false
	}
	// MakeWithData 经 NewViewWithData 拷贝到 gVisor 自持的 chunk，桥接切片可立即复用。
	pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(packet)})
	d.endpoint.InjectInbound(protocol, pkt)
	pkt.DecRef()
	return true
}

func PushPacket(packet []byte) bool {
	d := activePacketDevice.Load()
	return d != nil && d.inject(packet)
}
func StopPacketFlow() string {
	stopPacketFlow()
	return encodeReply(map[string]bool{"tun": false}, nil)
}

// StopApplePacketTunnel 只由 NetworkExtension 的停止或启动失败回调调用。
// 系统已收回隧道，不能像普通 core.stop 一样把 RESOURCE_BUSY 退回给用户重试。
func StopApplePacketTunnel() string {
	return encodeReply(map[string]bool{"tun": false}, defaultEngine.stopApplePacketTunnel())
}

func (e *Engine) stopApplePacketTunnel() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.waitForRetirementLocked()
	stopPacketFlow()
	return e.stopMobileSessionLocked()
}

func stopPacketFlow() {
	packetLifecycle.Lock()
	defer packetLifecycle.Unlock()
	if d := activePacketDevice.Swap(nil); d != nil {
		_ = d.Close()
	}
}
func packetFlowActive() bool {
	d := activePacketDevice.Load()
	return d != nil && !d.closed.Load() && d.context.Err() == nil
}
