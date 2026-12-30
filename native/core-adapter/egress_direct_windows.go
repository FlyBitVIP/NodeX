//go:build windows

package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"time"
	"unsafe"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/dialer"
	C "github.com/metacubex/mihomo/constant"
	"golang.org/x/sys/windows"
)

type windowsUplink struct {
	name    string
	metric  uint64
	network string
}

// Windows 默认路由可以由另一个 VPN 抢占。仅为首页检测创建绑定外部联网接口的
// Mihomo DIRECT 实例。系统路由、业务连接、系统代理和其他内核实例均不受影响。
func directObservationRoute(_ C.Proxy, _ uint64, _ bool, _ []string) (directObservation, error) {
	preferred := dialer.DefaultInterface.Load()
	for _, family := range []uint16{windows.AF_INET, windows.AF_INET6} {
		uplink := windowsDefaultUplink(family, preferred)
		if uplink.name == "" {
			continue
		}
		direct := outbound.NewDirectWithOption(outbound.DirectOption{Name: "DIRECT", BasicOption: outbound.BasicOption{Interface: uplink.name}})
		ipv6Only := family == windows.AF_INET6
		return directObservation{proxy: adapter.NewProxy(direct), endpoint: directEgressEndpoint(ipv6Only), network: uplink.network,
			lookupAddresses: func(ctx context.Context, host string) ([]netip.Addr, error) {
				return physicalEchoAddresses(ctx, host, windowsUplinkDNS(uplink.name), ipv6Only, func(ctx context.Context, network, addr string) (net.Conn, error) {
					return dialer.DialContext(ctx, network, addr, dialer.WithInterface(uplink.name))
				})
			}}, nil
	}
	return directObservation{}, failure("NO_DIRECT_NETWORK", "未找到可用于检测直连出口的联网网卡", true)
}

func windowsUplinkDNS(name string) []string {
	size := uint32(15000)
	for {
		buf := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0]))
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, windows.GAA_FLAG_SKIP_UNICAST|windows.GAA_FLAG_SKIP_ANYCAST|windows.GAA_FLAG_SKIP_MULTICAST, 0, first, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW && size > uint32(len(buf)) && size < 4<<20 {
			continue
		}
		if err != nil {
			return nil
		}
		for a := first; a != nil; a = a.Next {
			if !strings.EqualFold(windows.UTF16PtrToString(a.FriendlyName), name) {
				continue
			}
			var dns []string
			for item := a.FirstDnsServerAddress; item != nil; item = item.Next {
				ip, ok := netip.AddrFromSlice(item.Address.IP())
				if !ok {
					continue
				}
				if ip.Is6() && ip.IsLinkLocalUnicast() {
					ip = ip.WithZone(name)
				}
				dns = append(dns, ip.Unmap().String())
			}
			return dns
		}
		return nil
	}
}

func windowsDefaultUplink(family uint16, preferred string) windowsUplink {
	var table *windows.MibIpForwardTable2
	if windows.GetIpForwardTable2(family, &table) != nil {
		return windowsUplink{}
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))
	var best windowsUplink
	for _, row := range table.Rows() {
		if row.DestinationPrefix.PrefixLength != 0 || row.Loopback != 0 || row.ValidLifetime == 0 {
			continue
		}
		card := windows.MibIfRow2{InterfaceLuid: row.InterfaceLuid}
		if windows.GetIfEntry2Ex(windows.MibIfEntryNormalWithoutStatistics, &card) != nil || !physicalEgressCard(&card) {
			continue
		}
		name := windows.UTF16ToString(card.Alias[:])
		if preferred != "" && !strings.EqualFold(preferred, name) {
			continue
		}
		link := windows.MibIpInterfaceRow{Family: family, InterfaceLuid: row.InterfaceLuid}
		if windows.GetIpInterfaceEntry(&link) != nil || link.Connected == 0 || link.DisableDefaultRoutes != 0 {
			continue
		}
		metric := uint64(row.Metric) + uint64(link.Metric)
		if best.name == "" || metric < best.metric {
			best = windowsUplink{name, metric, fmt.Sprintf("/%d/%d/%v/%v", family, row.InterfaceLuid, card.NetworkGuid, row.NextHop)}
		}
	}
	return best
}

func physicalEgressCard(row *windows.MibIfRow2) bool {
	// MIB_IF_ROW2 的 HardwareInterface 位由操作系统提供，不把名字像 Wi-Fi 的
	// 虚拟隧道当实体接口。Hyper-V 外部交换机的宿主 IP 可能在 vEthernet 上。
	const hardwareInterface = 1
	if row.OperStatus != windows.IfOperStatusUp || row.TunnelType != 0 ||
		row.Type == windows.IF_TYPE_SOFTWARE_LOOPBACK || row.Type == windows.IF_TYPE_TUNNEL || row.Type == 53 { // IF_TYPE_PROP_VIRTUAL
		return false
	}
	return row.InterfaceAndOperStatusFlags&hardwareInterface != 0 ||
		(row.Type == windows.IF_TYPE_ETHERNET_CSMACD && strings.Contains(windows.UTF16ToString(row.Description[:]), "Hyper-V Virtual Ethernet"))
}
func subscriptionDirectDial(ctx context.Context, network, address string, _ subscriptionDownloadOptions) (net.Conn, error) {
	return windowsSubscriptionDial(ctx, network, address, tunActive(), net.DefaultResolver.LookupNetIP,
		(&net.Dialer{}).DialContext, windowsSubscriptionUplinkDial)
}

func windowsSubscriptionDial(ctx context.Context, network, address string, tun bool, lookup subscriptionLookup,
	systemDial, physicalDial subscriptionDial,
) (net.Conn, error) {
	if tun {
		return physicalDial(ctx, network, address)
	}
	// 没有本机 TUN 时优先使用 Windows 的原生 DNS、hosts 和正常路由。
	// 此阶段仅建立直连套接字，系统代理由下载阶段单独处理。
	conn, err := subscriptionResolvedDial(ctx, network, address, func(ctx context.Context, family, host string) ([]netip.Addr, error) {
		query, stop := subscriptionLookupContext(ctx, 1)
		defer stop()
		ips, err := lookup(query, family, host)
		if err != nil && errors.Is(query.Err(), context.DeadlineExceeded) {
			return nil, &net.DNSError{Err: query.Err().Error(), Name: host, IsTimeout: true, IsTemporary: true}
		}
		return ips, err
	}, systemDial)
	var dnsErr *net.DNSError
	// 不改写有效的否定应答，也不把 TCP 连接错误当成 DNS 故障。
	if !errors.As(err, &dnsErr) || dnsErr.IsNotFound || ctx.Err() != nil {
		return conn, err
	}
	fallback, fallbackErr := physicalDial(ctx, network, address)
	var apiErr *APIError
	if errors.As(fallbackErr, &apiErr) && (apiErr.Code == "SUBSCRIPTION_NO_NETWORK" || apiErr.Code == "SUBSCRIPTION_NO_DNS") {
		return nil, err
	}
	return fallback, fallbackErr
}

func windowsSubscriptionUplinkDial(ctx context.Context, network, address string) (net.Conn, error) {
	host, _, _ := net.SplitHostPort(address)
	if ip, err := netip.ParseAddr(host); err == nil && ip.IsLoopback() || strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") {
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	// 使用不同地址族的默认物理网卡。去重后给下一网卡预留部分下载预算。
	var uplinks []string
	for _, family := range []uint16{windows.AF_INET, windows.AF_INET6} {
		uplink := windowsDefaultUplink(family, "")
		if uplink.name != "" && (len(uplinks) == 0 || !strings.EqualFold(uplinks[0], uplink.name)) {
			uplinks = append(uplinks, uplink.name)
		}
	}
	var lastErr error
	for i, name := range uplinks {
		attempt, stop := context.WithCancel(ctx)
		if deadline, ok := ctx.Deadline(); ok && len(uplinks)-i > 1 {
			stop()
			attempt, stop = context.WithTimeout(ctx, time.Until(deadline)/time.Duration(len(uplinks)-i))
		}
		dial := func(ctx context.Context, network, target string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, target, dialer.WithInterface(name))
		}
		conn, err := subscriptionResolvedDial(attempt, network, address, func(ctx context.Context, family, host string) ([]netip.Addr, error) {
			return subscriptionUplinkDNS(ctx, family, host, windowsUplinkDNS(name), dial)
		}, dial)
		stop()
		if err == nil {
			return conn, nil
		}
		lastErr = err
		var dnsErr *net.DNSError
		if ctx.Err() != nil || errors.As(err, &dnsErr) && dnsErr.IsNotFound {
			break
		}
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, failure("SUBSCRIPTION_NO_NETWORK", "没有可用于直连订阅的物理网络", true)
}
