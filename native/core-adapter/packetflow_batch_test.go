//go:build with_gvisor

package coreadapter

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"testing"

	"github.com/metacubex/gvisor/pkg/buffer"
	"github.com/metacubex/gvisor/pkg/tcpip/link/channel"
	"github.com/metacubex/gvisor/pkg/tcpip/stack"
)

type packetBurstRecorder struct {
	frames []byte
	count  int
}

type packetLoopbackWriter struct{ *packetTestWriter }

func (w *packetLoopbackWriter) WritePackets(batch []byte) error {
	if !consumePacketBatch(batch, func(packet []byte) bool {
		return w.WritePacket(packet, int32(packet[0]>>4)) == nil
	}) {
		return errors.New("系统桥接批次不完整")
	}
	return nil
}

func TestPacketFlowBatchRoundTrip(t *testing.T) {
	featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	go func() {
		buffer := make([]byte, 2048)
		for {
			n, addr, err := udp.ReadFromUDP(buffer)
			if err != nil {
				return
			}
			_, _ = udp.WriteToUDP(buffer[:n], addr)
		}
	}()
	writer := &packetLoopbackWriter{&packetTestWriter{packets: make(chan []byte, 32)}}
	device, err := newPacketDevice(writer)
	if err != nil {
		t.Fatal(err)
	}
	if !activePacketDevice.CompareAndSwap(nil, device) {
		device.Close()
		t.Fatal("测试前已有 PacketFlow")
	}
	defer stopPacketFlow()
	var batch []byte
	for i := range 8 {
		packet := ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), netip.MustParseAddr("127.0.0.1"),
			42527, uint16(udp.LocalAddr().(*net.UDPAddr).Port), []byte{0x77, byte(i)})
		batch = binary.BigEndian.AppendUint16(batch, uint16(len(packet)))
		batch = append(batch, packet...)
	}
	if !PushPackets(batch) {
		t.Fatal("真实 PacketFlow 未接收完整批次")
	}
	clear(batch) // 模拟系统立即回收桥接缓冲区。
	var seen [8]bool
	for range seen {
		response := waitPacket(t, writer.packets, 4)
		data := response[int(response[0]&15)*4+8:]
		if len(data) != 2 || data[0] != 0x77 || int(data[1]) >= len(seen) || seen[data[1]] {
			t.Fatalf("批次经 gVisor 和本机 UDP 往返后收到重复或错误内容 %x", data)
		}
		seen[data[1]] = true
	}
}

func (w *packetBurstRecorder) WritePacket(packet []byte, version int32) error {
	if int32(packet[0]>>4) != version {
		return errors.New("单包协议不匹配")
	}
	w.frames = binary.BigEndian.AppendUint16(w.frames[:0], uint16(len(packet)))
	w.frames = append(w.frames, packet...)
	w.count++
	return nil
}

func (w *packetBurstRecorder) WritePackets(batch []byte) error {
	w.frames = batch
	w.count++
	return nil
}

func TestPacketFlowBatchPressure(t *testing.T) {
	writer := &packetBurstRecorder{}
	ctx, cancel := context.WithCancel(context.Background())
	device := &packetDevice{endpoint: channel.New(128, 1500, ""), writer: writer, context: ctx, cancel: cancel}
	defer device.Close()
	// 轮换 IPv4 / IPv6，加上未使用的预留头和实际推入的头，覆盖拆散的底层 view。
	for _, size := range []int{20, 40, 1500, 65535} {
		total := 128
		if size == 1500 {
			total = 128 * 128
		}
		sent, received := 0, 0
		writer.count = 0
		for sent < total {
			var list stack.PacketBufferList
			for i := 0; i < 128; i++ {
				payload := bytes.Repeat([]byte{byte(sent)}, size-8)
				packet := stack.NewPacketBuffer(stack.PacketBufferOptions{
					ReserveHeaderBytes: 24, Payload: buffer.MakeWithData(payload),
				})
				header := packet.NetworkHeader().Push(8)
				header[0] = 0x45
				if size >= 40 && sent%2 != 0 {
					header[0] = 0x60
				}
				binary.BigEndian.PutUint32(header[1:], uint32(sent))
				list.PushBack(packet)
				sent++
			}
			n, err := device.endpoint.WritePackets(list)
			list.DecRef()
			if n != 128 || err != nil {
				t.Fatalf("写入测试队列失败 %d %v", n, err)
			}
			for packet := device.endpoint.Read(); packet != nil; packet = device.endpoint.Read() {
				if err := device.writeReady(packet, writer); err != nil {
					t.Fatal(err)
				}
				if !consumePacketBatch(writer.frames, func(data []byte) bool {
					if len(data) != size || int(binary.BigEndian.Uint32(data[1:])) != received || data[size-1] != byte(received) {
						t.Fatalf("批次丢包或包序错乱 %d/%d", received, sent)
					}
					want := byte(0x45)
					if size >= 40 && received%2 != 0 {
						want = 0x60
					}
					received++
					return data[0] == want
				}) {
					t.Fatal("批次格式不正确")
				}
			}
		}
		if received != total || size <= 1500 && writer.count != total/packetBatchCount {
			t.Fatalf("包长 %d，预期 %d，收到 %d，跨桥 %d", size, total, received, writer.count)
		}
	}
}

func TestPacketFlowBatchBoundsAndMalformedFrames(t *testing.T) {
	valid := []byte{0, 1, 0x45}
	for _, invalid := range [][]byte{nil, {0}, {0, 0}, {0, 2, 1}, append(valid, 1),
		bytes.Repeat(valid, packetBatchCount+1), make([]byte, packetBatchBytes+1)} {
		if consumePacketBatch(invalid, func([]byte) bool {
			t.Fatal("非法批次不能部分提交")
			return true
		}) {
			t.Fatal("未拦截错误的帧边界")
		}
	}
	calls := 0
	if consumePacketBatch(bytes.Repeat(valid, 3), func([]byte) bool {
		calls++
		return calls != 2
	}) || calls != 3 {
		t.Fatal("单个无效 IP 包不能中断后续有效包")
	}
}
