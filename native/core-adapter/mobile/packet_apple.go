//go:build darwin || ios || nodex_apple_bindings

package mobile

import core "nodex/core-adapter"

type PacketWriter interface {
	WritePacket(packet []byte, version int32) error
	WritePackets(batch []byte) error
}

func StartPacketFlow(writer PacketWriter) string { return core.StartPacketFlow(writer) }
func PushPacket(packet []byte) bool              { return core.PushPacket(packet) }
func PushPackets(batch []byte) bool              { return core.PushPackets(batch) }

// 保留原生桥接函数名，系统退场时由内核统一关闭 PacketFlow 和转发实例。
func StopPacketFlow() string { return core.StopApplePacketTunnel() }
