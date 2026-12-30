//go:build darwin && !ios

// 由 launchd 按需启动。只管理一个 utun 和一份本机系统代理，不读取订阅或执行外部命令。
package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"strconv"
	"time"

	tun "github.com/metacubex/sing-tun"
	"golang.org/x/sys/unix"

	"nodex/core-adapter/internal/mactun"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	if len(os.Args) != 2 || os.Geteuid() != 0 || os.Getppid() != 1 {
		return errors.New("只允许由系统启动 TUN 助手")
	}
	uid, err := strconv.ParseUint(os.Args[1], 10, 32)
	if err != nil || uid == 0 {
		return errors.New("无效的授权信息")
	}
	listener, err := systemListener()
	if err != nil {
		return err
	}
	defer listener.Close()
	// 上次助手被强制结束时可能没有机会恢复系统代理。恢复失败不应阻止单独开启 TUN。
	if err := recoverSystemProxy(); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
	// 限制通过身份核验的控制连接数，两个长期会话之外还需留出版本握手和重连的位置。
	var sessions mactun.Sessions
	busy := make(chan struct{}, 4)
	updated := make(chan struct{})
	for {
		if err := listener.SetDeadline(time.Now().Add(20 * time.Second)); err != nil {
			return err
		}
		conn, err := listener.AcceptUnix()
		select {
		case <-updated:
			if conn != nil {
				conn.Close()
			}
			return nil
		default:
		}
		if errors.Is(err, os.ErrDeadlineExceeded) {
			if len(busy) == 0 {
				return nil
			}
			continue
		}
		if err != nil {
			return err
		}
		if !authorizedPeer(conn, uint32(uid)) {
			conn.Close()
			continue
		}
		select {
		case busy <- struct{}{}:
			go func() {
				defer func() { <-busy }()
				defer conn.Close()
				if err := serve(conn, &sessions, func() {
					// 空闲时才会接收升级。原子替换后将监听权交还 launchd，用新版处理下一条连接。
					close(updated)
					listener.Close()
				}); err != nil {
					fmt.Fprintln(os.Stderr, err)
				}
			}()
		default:
			_, _ = conn.Write([]byte("网络助手繁忙，请稍后重试"))
			conn.Close()
		}
	}
}

func serve(conn *net.UnixConn, sessions *mactun.Sessions, restart func()) error {
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	hello := mactun.Hello(mactun.Revision())
	if _, err := conn.Write(hello[:]); err != nil {
		return err
	}
	reader := bufio.NewReader(conn)
	kind, err := reader.Peek(1)
	if errors.Is(err, io.EOF) {
		return nil // 宿主仅唤醒助手执行启动恢复，没有请求新资源。
	}
	if err != nil {
		return err
	}
	if kind[0] == mactun.Upgrade {
		release, err := sessions.Reserve(true, true)
		if err != nil {
			return err
		}
		if err := installSignedUpdate(reader, mactun.HelperPath); err != nil {
			release()
			return err
		}
		// 直到进程结束都保持独占，避免已开始握手的连接在旧助手中创建会话。
		_, err = conn.Write([]byte{1})
		restart()
		return err
	}
	req, err := mactun.ReadRequest(reader)
	if err != nil {
		return err
	}
	if req.ProxyPort != 0 {
		return sessions.ServeProxy(conn, req.ProxyPort, openSystemProxy)
	}
	release, err := sessions.Reserve(true, false)
	if err != nil {
		_, _ = conn.Write([]byte(err.Error()))
		return err
	}
	defer release()
	device, err := openDevice(req)
	if err != nil {
		_, _ = conn.Write([]byte(err.Error()))
		return err
	}
	// 只把数据面的描述符复制给普通用户的 Mihomo。保留原句柄以管理临时解析器的生命周期。
	_, _, err = conn.WriteMsgUnix([]byte{1}, unix.UnixRights(device.NodexDescriptor()), nil)
	if err == nil {
		conn.SetDeadline(time.Time{})
		// 正常断开、宿主崩溃、被强制结束均会产生 EOF。连接建立后不再接受任何指令。
		var b [1]byte
		_, _ = conn.Read(b[:])
	}
	return errors.Join(err, device.Close())
}

func deviceOptions(req mactun.Request) tun.Options {
	ipv6 := netip.MustParsePrefix(mactun.IPv6)
	options := tun.Options{
		MTU: 1500, AutoRoute: true, DNSMode: tun.DNSModeHijack,
		Inet4Address: []netip.Prefix{netip.MustParsePrefix(mactun.IPv4)},
		Inet6Address: []netip.Prefix{ipv6},
		// macOS 设置 IPv6 地址时已为 utun 建立直连路由。共享排除表仍需保留 DNS 网段，
		// 额外的静态路由排除该网段，避免重复添加导致 EEXIST。
		Inet6RouteExcludeAddress: []netip.Prefix{ipv6.Masked()},
	}
	for _, p := range req.Exclude {
		if p.Addr().Is4() {
			options.Inet4RouteExcludeAddress = append(options.Inet4RouteExcludeAddress, p)
		} else {
			options.Inet6RouteExcludeAddress = append(options.Inet6RouteExcludeAddress, p)
		}
	}
	return options
}

func openDevice(req mactun.Request) (*tun.NativeTun, error) {
	options := deviceOptions(req)
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	taken := make(map[string]bool)
	for _, iface := range interfaces {
		taken[iface.Name] = true
	}
	for i := 0; i < 256; i++ {
		options.Name = "utun" + strconv.Itoa(i)
		if taken[options.Name] {
			continue
		}
		device, err := tun.New(options)
		if errors.Is(err, unix.EBUSY) {
			continue // 枚举后另一个 VPN 抢占了编号
		}
		if err != nil {
			return nil, err
		}
		return device.(*tun.NativeTun), nil
	}
	return nil, errors.New("没有可用的 utun 接口")
}
