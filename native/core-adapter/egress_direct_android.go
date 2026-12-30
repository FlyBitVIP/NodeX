//go:build android

package coreadapter

/*
#cgo LDFLAGS: -landroid
#include <android/multinetwork.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdlib.h>
static int bind_egress_network(unsigned long long network, int fd) {
	return android_setsocknetwork((net_handle_t)network, fd) == 0 ? 0 : errno;
}
*/
import "C"

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/resolver"
	MC "github.com/metacubex/mihomo/constant"
)

type androidObservationProxy struct {
	MC.Proxy
	network uint64
}

func directObservationRoute(proxy MC.Proxy, handle uint64, ipv6Only bool, dns []string) (directObservation, error) {
	if handle == 0 {
		return directObservation{}, failure("NO_DIRECT_NETWORK", "未找到可用于检测直连出口的非 VPN 网络", true)
	}
	p := androidObservationProxy{proxy, handle}
	return directObservation{proxy: p, endpoint: directEgressEndpoint(ipv6Only), network: fmt.Sprintf("/%d/%t", handle, ipv6Only),
		lookupAddresses: func(ctx context.Context, host string) ([]netip.Addr, error) {
			return physicalEchoAddresses(ctx, host, dns, ipv6Only, p.dial)
		}}, nil
}

// Network.bindSocket 的 NDK 等价接口，在 TCP connect 前只绑定这一个 fd；
// 系统若禁止绕过其他 VPN，返回错误，不回退到 VPN 默认网络，也不绑定整个进程。
func (p androidObservationProxy) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	networkDialer := &net.Dialer{Control: func(_, _ string, raw syscall.RawConn) error {
		var bindErr C.int
		if err := raw.Control(func(fd uintptr) { bindErr = C.bind_egress_network(C.ulonglong(p.network), C.int(fd)) }); err != nil {
			return err
		}
		if bindErr != 0 {
			return syscall.Errno(bindErr)
		}
		return nil
	}}
	return dialer.DialContext(ctx, network, addr, dialer.WithResolver(resolver.NodexDNS().DirectHostResolver),
		dialer.WithNetDialer(dialer.NetDialerFunc(networkDialer.DialContext)))
}

func (p androidObservationProxy) DialContext(ctx context.Context, m *MC.Metadata) (MC.Conn, error) {
	socket, err := p.dial(ctx, "tcp", m.RemoteAddress())
	if err != nil {
		return nil, err
	}
	return outbound.NewConn(socket, p.Proxy.Adapter()), nil
}

// Android 的同步 getaddrinfo 没有取消接口。下载超时后停止等待，并限制批量刷新时
// 仍在系统中收尾的解析数量。
var androidSubscriptionDNSSlots = make(chan struct{}, 8)

type androidSubscriptionDNSResult struct {
	addresses []netip.Addr
	err       error
}

func (p androidObservationProxy) lookupSubscription(ctx context.Context, family, host string) ([]netip.Addr, error) {
	select {
	case androidSubscriptionDNSSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	result := make(chan androidSubscriptionDNSResult, 1)
	go func() {
		defer func() { <-androidSubscriptionDNSSlots }()
		addresses, err := androidResolveSubscription(p.network, family, host)
		result <- androidSubscriptionDNSResult{addresses: addresses, err: err}
	}()
	select {
	case reply := <-result:
		return reply.addresses, reply.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func androidResolveSubscription(network uint64, family, host string) ([]netip.Addr, error) {
	name := C.CString(host)
	defer C.free(unsafe.Pointer(name))
	hints := C.struct_addrinfo{ai_family: C.AF_UNSPEC, ai_socktype: C.SOCK_STREAM}
	switch family {
	case "ip4":
		hints.ai_family = C.AF_INET
	case "ip6":
		hints.ai_family = C.AF_INET6
	}
	var result *C.struct_addrinfo
	status := C.android_getaddrinfofornetwork(C.net_handle_t(network), name, nil, &hints, &result)
	if status != 0 {
		return nil, &net.DNSError{Err: C.GoString(C.gai_strerror(status)), Name: host,
			IsNotFound: status == C.EAI_NONAME || status == C.EAI_NODATA, IsTemporary: status == C.EAI_AGAIN}
	}
	if result == nil {
		return nil, &net.DNSError{Err: "没有地址记录", Name: host, IsNotFound: true}
	}
	defer C.freeaddrinfo(result)
	var addresses []netip.Addr
	seen := make(map[netip.Addr]bool)
	for current := result; current != nil; current = current.ai_next {
		if current.ai_addr == nil {
			continue
		}
		var ip netip.Addr
		switch current.ai_family {
		case C.AF_INET:
			sock := (*C.struct_sockaddr_in)(unsafe.Pointer(current.ai_addr))
			ip = netip.AddrFrom4(*(*[4]byte)(unsafe.Pointer(&sock.sin_addr)))
		case C.AF_INET6:
			sock := (*C.struct_sockaddr_in6)(unsafe.Pointer(current.ai_addr))
			ip = netip.AddrFrom16(*(*[16]byte)(unsafe.Pointer(&sock.sin6_addr)))
			if sock.sin6_scope_id != 0 {
				ip = ip.WithZone(strconv.FormatUint(uint64(sock.sin6_scope_id), 10))
			}
		}
		if ip.IsValid() && !seen[ip] {
			addresses = append(addresses, ip)
			seen[ip] = true
		}
	}
	return addresses, nil
}

func subscriptionDirectDial(ctx context.Context, network, address string, opts subscriptionDownloadOptions) (net.Conn, error) {
	host, _, _ := net.SplitHostPort(address)
	if ip, err := netip.ParseAddr(host); err == nil && ip.IsLoopback() || strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") {
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	if opts.PhysicalNetwork == 0 {
		return nil, failure("SUBSCRIPTION_NO_NETWORK", "没有可用的物理网络连接", true)
	}
	uplink := androidObservationProxy{network: opts.PhysicalNetwork}
	// 由选中物理网络的系统 DNS 解析，保留 Private DNS 和 DNS64 配置。
	// 系统解析失败时不覆盖为明文 DNS，也不进入当前 VPN。
	return subscriptionResolvedDial(ctx, network, address, uplink.lookupSubscription, uplink.dial)
}
