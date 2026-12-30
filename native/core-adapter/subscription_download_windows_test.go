//go:build windows

package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestWindowsSubscriptionDialPrefersSystemDNSUnlessTunIsActive(t *testing.T) {
	const server = "subscription.example"
	const address = server + ":443"
	ip := netip.MustParseAddr("192.0.2.42")
	for _, test := range []struct {
		name         string
		tun          bool
		lookupError  error
		wantSystem   bool
		wantPhysical bool
	}{
		{name: "无物理网卡也应直连", wantSystem: true},
		{name: "DNS 暂时故障才尝试物理网卡", lookupError: &net.DNSError{IsTemporary: true}, wantSystem: true, wantPhysical: true},
		{name: "保留系统的否定应答", lookupError: &net.DNSError{IsNotFound: true}, wantSystem: true},
		{name: "TUN 已启用则只用物理网卡", tun: true, wantPhysical: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var system, physical bool
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			conn, peer := net.Pipe()
			defer conn.Close()
			defer peer.Close()
			got, err := windowsSubscriptionDial(ctx, "tcp", address, test.tun,
				func(dns context.Context, family, host string) ([]netip.Addr, error) {
					system = true
					dnsDeadline, ok := dns.Deadline()
					deadline, _ := ctx.Deadline()
					if family != "ip" || host != server || !ok || !dnsDeadline.Before(deadline) {
						t.Fatalf("系统 DNS 没有保留订阅主机或拨号预算：%q %q", family, host)
					}
					return []netip.Addr{ip}, test.lookupError
				},
				func(_ context.Context, network, addr string) (net.Conn, error) {
					if network != "tcp" || addr != "192.0.2.42:443" || test.wantPhysical {
						t.Fatalf("错误的系统拨号参数：%q %q", network, addr)
					}
					return conn, nil
				},
				func(_ context.Context, network, addr string) (net.Conn, error) {
					physical = true
					if network != "tcp" || addr != address {
						t.Fatalf("物理回退改变了订阅主机：%q %q", network, addr)
					}
					return conn, nil
				})
			if system != test.wantSystem || physical != test.wantPhysical {
				t.Fatalf("实际解析路径错误：system=%t physical=%t", system, physical)
			}
			if test.lookupError != nil && !test.wantPhysical {
				if !errors.Is(err, test.lookupError) || got != nil {
					t.Fatalf("否定应答被覆盖：%v", err)
				}
			} else if err != nil || got != conn {
				t.Fatalf("未能完成订阅拨号：%v", err)
			}
		})
	}
}
