//go:build android

package coreadapter

import (
	"net"
	"net/netip"
	"syscall"
	"testing"

	"github.com/metacubex/mihomo/component/process"
	C "github.com/metacubex/mihomo/constant"
)

type trafficApplicationHandler struct {
	ProtectHandler
	queries       int
	protocol      int32
	local, remote netip.AddrPort
	unknown       bool
}

func (h *trafficApplicationHandler) Protect(int32) (bool, error) { return true, nil }

func (h *trafficApplicationHandler) TrafficApplication(protocol int32, localIP []byte, localPort int32, remoteIP []byte, remotePort int32) (string, error) {
	local, _ := netip.AddrFromSlice(localIP)
	remote, _ := netip.AddrFromSlice(remoteIP)
	h.queries++
	h.protocol = protocol
	h.local = netip.AddrPortFrom(local, uint16(localPort))
	h.remote = netip.AddrPortFrom(remote, uint16(remotePort))
	if h.unknown {
		return "", nil
	}
	return "com.example.browser\n浏览器", nil
}

func TestAndroidTrafficApplication(t *testing.T) {
	handler := &trafficApplicationHandler{}
	previous := androidProtection.Swap(newProtectState(handler))
	defer androidProtection.Store(previous)

	for _, test := range []struct {
		network       C.NetWork
		protocol      int32
		local, remote string
	}{
		{C.TCP, syscall.IPPROTO_TCP, "198.18.0.1:54321", "198.18.1.2:443"},
		{C.UDP, syscall.IPPROTO_UDP, "[fdfe:dcba:9876::1]:54321", "[2001:db8::2]:443"},
	} {
		// 运行到流量跟踪器时，fake-IP 可能已被规则或 DNS 映射改写。
		meta := &C.Metadata{Type: C.TUN, NetWork: test.network, DstIP: netip.MustParseAddr("192.0.2.1"), Host: "example.test"}
		local, remote := netip.MustParseAddrPort(test.local), netip.MustParseAddrPort(test.remote)
		if test.network == C.TCP {
			meta.RawSrcAddr, meta.RawDstAddr = net.TCPAddrFromAddrPort(local), net.TCPAddrFromAddrPort(remote)
		} else {
			meta.RawSrcAddr, meta.RawDstAddr = net.UDPAddrFromAddrPort(local), net.UDPAddrFromAddrPort(remote)
		}
		name, err := process.FindPackageName(meta)
		if err != nil || name != "com.example.browser" {
			t.Fatalf("应用规则没有识别当前连接：%q %v", name, err)
		}
		meta.Process = name
		pkg, label := trafficIdentity(meta)
		if pkg != "com.example.browser" || label != "浏览器" || handler.protocol != test.protocol || handler.local != local || handler.remote != remote {
			t.Fatalf("incorrect application or original tuple: %q %q %+v", pkg, label, handler)
		}
		meta.Type = C.INNER
		if pkg, _ := androidTrafficApplication(meta); pkg != "" {
			t.Fatal("internal traffic was attributed to an app")
		}
		meta.Type, meta.RawDstAddr = C.TUN, nil
		if pkg, _ := androidTrafficApplication(meta); pkg != "" {
			t.Fatal("missing destination was guessed")
		}
	}
	if handler.queries != 2 {
		t.Fatalf("unexpected number of JNI calls: %d", handler.queries)
	}
	// 同一个源端口以后可能属于其他应用，不能用显示名缓存推断新连接的应用。
	handler.unknown = true
	meta := &C.Metadata{Type: C.TUN, NetWork: C.UDP, RawSrcAddr: net.UDPAddrFromAddrPort(handler.local), RawDstAddr: net.UDPAddrFromAddrPort(handler.remote)}
	if name, err := process.FindPackageName(meta); err == nil || name != "" || handler.queries != 3 {
		t.Fatalf("未确认归属的连接不应命中旧包名：%q %v", name, err)
	}
}
