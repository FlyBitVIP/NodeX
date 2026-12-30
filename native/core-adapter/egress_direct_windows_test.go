//go:build windows

package coreadapter

import (
	"context"
	"net"
	"net/netip"
	"os"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"golang.org/x/sys/windows"
)

func TestDirectObservationRejectsTunnelAndUnconnectedAdapters(t *testing.T) {
	for _, tc := range []struct {
		kind, status uint32
		flags        uint8
		want         bool
	}{
		{windows.IF_TYPE_ETHERNET_CSMACD, windows.IfOperStatusUp, 1, true},
		{windows.IF_TYPE_IEEE80211, windows.IfOperStatusUp, 1, true},
		{53, windows.IfOperStatusUp, 1, false},
		{windows.IF_TYPE_TUNNEL, windows.IfOperStatusUp, 1, false},
		{windows.IF_TYPE_ETHERNET_CSMACD, windows.IfOperStatusUp, 0, false},
		{windows.IF_TYPE_IEEE80211, windows.IfOperStatusDown, 1, false},
	} {
		card := windows.MibIfRow2{Type: tc.kind, OperStatus: tc.status, InterfaceAndOperStatusFlags: tc.flags}
		if got := physicalEgressCard(&card); got != tc.want {
			t.Fatalf("%+v: %v", tc, got)
		}
	}
}

// 套接字的本地地址仅用于断言，不写入测试日志。
type directTestProxy struct {
	C.Proxy
	local netip.Addr
}

func (p *directTestProxy) DialContext(ctx context.Context, m *C.Metadata) (C.Conn, error) {
	socket, err := p.Proxy.DialContext(ctx, m)
	if err == nil {
		local, _ := netip.ParseAddrPort(socket.LocalAddr().String())
		p.local = local.Addr().Unmap()
	}
	return socket, err
}

// 联网测试只记录接口和协议，隐藏公网和局域网 IP。
func TestLiveDirectObservationSocketUsesSelectedUplink(t *testing.T) {
	if os.Getenv("NODEX_LIVE_DIRECT_EGRESS") != "1" {
		t.Skip("未启用真实网络验收")
	}
	route, err := directObservationRoute(nil, 0, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	binding := windowsDefaultUplink(windows.AF_INET, "")
	if route.endpoint == ipv6EgressEndpoint {
		binding = windowsDefaultUplink(windows.AF_INET6, "")
	}
	link, err := net.InterfaceByName(binding.name)
	if err != nil {
		t.Fatal("接口不存在")
	}
	observed := &directTestProxy{Proxy: route.proxy}
	route.proxy = observed
	resolve := route.lookupAddresses
	lookupCount := 0
	route.lookupAddresses = func(ctx context.Context, host string) ([]netip.Addr, error) {
		lookupCount++
		return resolve(ctx, host)
	}
	value := route.lookup(ctx, EgressResult{Mode: "direct", Kind: "direct"})
	if value.Status != "ok" || !observed.local.IsValid() {
		t.Fatal("实际直连探测失败", value.Error)
	}
	if lookupCount != 1 {
		t.Fatal("IP.SB 主接口未直接返回有效出口，测试经过了备用服务")
	}
	addresses, err := link.Addrs()
	if err != nil {
		t.Fatal("无法读取接口地址")
	}
	var found bool
	for _, a := range addresses {
		ip, err := netip.ParsePrefix(a.String())
		if err == nil && ip.Addr().Unmap() == observed.local {
			found = true
		}
	}
	if !found {
		t.Fatal("实际 TCP 本地地址不属于所选联网接口")
	}
	t.Logf("已验证 %s 上的实际套接字、本地接口归属和 HTTPS 公网出口应答", binding.name)
}
