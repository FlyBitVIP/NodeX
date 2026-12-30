//go:build !with_gvisor

package coreadapter

func packetFlowActive() bool { return false }
func stopPacketFlow()        {}
