//go:build with_gvisor

package coreadapter

import (
	"encoding/binary"
	"errors"
	"io"

	"github.com/metacubex/gvisor/pkg/tcpip/stack"
)

// Apple Go/ObjC 桥采用 [大端 uint16 长度][IP 包] 的连续帧，双方都校验边界。
// 只合并已排队的包，不设等待时间，不额外创建异步队列。
const (
	packetBatchCount = 32
	packetBatchBytes = 128 * 1024
	maxPacketBytes   = 65535
)

type packetBatchWriter interface {
	WritePackets(batch []byte) error
}

// 跳过未使用的头部预留空间，直接将报文复制到目标缓冲区。
func appendPacketBytes(dst []byte, packet *stack.PacketBuffer) []byte {
	views, offset := packet.AsViewList()
	for view := views.Front(); view != nil; view = view.Next() {
		data := view.AsSlice()
		if offset >= len(data) {
			offset -= len(data)
			continue
		}
		dst = append(dst, data[offset:]...)
		offset = 0
	}
	return dst
}

// 调用方交出首包引用，当前函数负责归还所有从 endpoint 取得的引用。
func (d *packetDevice) writeReady(first *stack.PacketBuffer, writer packetBatchWriter) error {
	ready := min(d.endpoint.NumQueued()+1, packetBatchCount)
	if writer == nil || ready == 1 || first.Size() > maxPacketBytes {
		defer first.DecRef()
		_, err := d.WritePacket(first)
		return err
	}
	frames := make([]byte, 0, ready*1502)
	packet := first
	for count := 1; packet != nil; count++ {
		size := packet.Size()
		if size == 0 || size > maxPacketBytes {
			// 无法用 uint16 表示的包保留原单包处理，不截断也不影响前面已收集的包。
			defer packet.DecRef()
			var prior error
			if len(frames) != 0 && !d.closed.Load() {
				prior = writer.WritePackets(frames)
			}
			_, err := d.WritePacket(packet)
			return errors.Join(prior, err)
		}
		frames = binary.BigEndian.AppendUint16(frames, uint16(size))
		frames = appendPacketBytes(frames, packet)
		packet.DecRef()
		if count >= ready || len(frames)+2+maxPacketBytes > packetBatchBytes || d.closed.Load() {
			break
		}
		packet = d.endpoint.Read()
	}
	if d.closed.Load() {
		return io.ErrClosedPipe
	}
	return writer.WritePackets(frames)
}

// 注入前依次校验帧边界和 IP 报文。每个批次绑定同一
// 设备实例，隧道重启期间不能把后半批旧包交给新设备。
func PushPackets(batch []byte) bool {
	d := activePacketDevice.Load()
	if d == nil || d.closed.Load() {
		return false
	}
	return consumePacketBatch(batch, d.inject)
}

func consumePacketBatch(batch []byte, inject func([]byte) bool) bool {
	if len(batch) == 0 || len(batch) > packetBatchBytes {
		return false
	}
	var frames [packetBatchCount][]byte
	count := 0
	for len(batch) != 0 {
		if count == len(frames) || len(batch) < 2 {
			return false
		}
		n := int(binary.BigEndian.Uint16(batch))
		batch = batch[2:]
		if n == 0 || n > len(batch) {
			return false
		}
		frames[count] = batch[:n:n]
		count++
		batch = batch[n:]
	}
	ok := true
	for _, packet := range frames[:count] {
		if !inject(packet) {
			// 单个非法 IP 包不影响同批内后续有效包；不重发已经接收的包。
			ok = false
		}
	}
	return ok
}
