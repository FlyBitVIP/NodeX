//go:build windows || (linux && !android) || (darwin && !ios)

package coreadapter

import (
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"testing"

	"github.com/metacubex/mihomo/component/profile/cachefile"
	LC "github.com/metacubex/mihomo/listener/config"
)

const desktopTunProfile = "ipv6: false\nrules: ['MATCH,DIRECT']\n"

// 仅替换权限检查、网卡和防护会话。核心状态机、订阅切换、TCP/UDP 监听仍走正式代码。
type desktopTunProbe struct {
	opens, closes, guardCloses  int
	openErr, closeErr, guardErr error
}

func (p *desktopTunProbe) open(LC.Tun, tunBackend) (io.Closer, error) {
	p.opens++
	if p.openErr != nil {
		return nil, p.openErr
	}
	return &guardedTun{
		listener: desktopTestTun(func() error { p.closes++; return p.closeErr }),
		guard:    desktopTestTun(func() error { p.guardCloses++; return p.guardErr }),
	}, nil
}

func startDesktopTunProbe(t *testing.T) (*Engine, *desktopTunProbe) {
	t.Helper()
	e := previewEngine(t)
	e.port = freeFeaturePort(t)
	dnsPort := freeFeaturePort(t)
	for dnsPort == e.port {
		dnsPort = freeFeaturePort(t)
	}
	// Mac 使用临时系统解析器和 TUN 内的 DNS 劫持，不应额外开放本机 DNS 端口。
	if runtime.GOOS != "darwin" {
		e.settings.DNS = map[string]any{"listen": fmt.Sprintf("127.0.0.1:%d", dnsPort)}
	}
	probe := &desktopTunProbe{}
	e.desktopTun = &desktopTunDriver{preflight: func() error { return nil }, open: probe.open}
	t.Cleanup(func() {
		probe.guardErr, probe.closeErr = nil, nil
		if reply := featureCall(t, e, "core.stop", nil); !reply.OK {
			t.Error(reply.Error)
		}
		cachefile.Cache().Close()
	})
	if reply := featureCall(t, e, "core.start", StartOptions{Config: desktopTunProfile}); !reply.OK || (e.dnsListener != nil) != (runtime.GOOS != "darwin") {
		t.Fatalf("未能启动本地代理和 DNS：%+v", reply.Error)
	}
	if reply := featureCall(t, e, "core.tun", map[string]bool{"enabled": true}); !reply.OK || !tunActive() || probe.opens != 1 {
		t.Fatalf("初次开启失败：%+v", reply.Error)
	}
	return e, probe
}

// 模拟两种系统授权，其余路径使用实际内核和 TCP 连接。切换任意一项或授权失败
// 都不能重建另一项，也不能断开仍在使用本地 Mixed 端口的连接。
func TestDesktopIndependentNetworkSwitches(t *testing.T) {
	e, probe := startDesktopTunProbe(t)
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	generation := e.generation
	proxyDenied := false
	e.systemProxySetter = func(enabled bool, port int) error {
		if enabled && (proxyDenied || e.port != port) {
			return failure("SYSTEM_PROXY_FAILED", "模拟系统代理授权失败", true)
		}
		return nil
	}
	check := func(method string, enabled, success, proxy, tun bool) {
		t.Helper()
		reply := featureCall(t, e, method, map[string]bool{"enabled": enabled, "confirmReconnect": true})
		if reply.OK != success || e.systemProxy != proxy || tunActive() != tun || e.generation != generation {
			t.Fatalf("%s=%v 状态异常：%+v，代理 %t，网卡 %t", method, enabled, reply, e.systemProxy, tunActive())
		}
		assertEcho(t, conn, method)
	}
	proxyDenied = true
	check("core.systemProxy", true, false, false, true)
	proxyDenied = false
	check("core.systemProxy", true, true, true, true)
	check("core.tun", false, true, true, false)
	probe.openErr = failure("TUN_START_FAILED", "模拟网卡授权失败", true)
	check("core.tun", true, false, true, false)
	probe.openErr = nil
	check("core.tun", true, true, true, true)
	check("core.systemProxy", false, true, false, true)
	check("core.tun", false, true, false, false)
}

func TestDesktopTunStopFailureNeverReusesClosedDevice(t *testing.T) {
	for _, part := range []string{"guard", "listener"} {
		t.Run(part, func(t *testing.T) {
			e, probe := startDesktopTunProbe(t)
			if part == "guard" {
				probe.guardErr = errors.New("模拟防护关闭失败")
			} else {
				probe.closeErr = errors.New("模拟网卡清理失败")
			}
			reply := featureCall(t, e, "core.stop", nil)
			if reply.OK || reply.Error.Code != "TUN_STOP_FAILED" || e.state != "stopped" || tunActive() || probe.closes != 1 || probe.guardCloses != 1 {
				t.Fatalf("清理失败不应继续报告连接：%+v，网卡 %+v", reply, probe)
			}
			if part == "guard" {
				if again := featureCall(t, e, "core.stop", nil); again.OK || probe.guardCloses != 2 || probe.closes != 1 {
					t.Fatalf("应单独重试失败的防护：%+v，网卡 %+v", again, probe)
				}
			}
			probe.guardErr, probe.closeErr = nil, nil
			enabled := true
			start := featureCall(t, e, "core.start", StartOptions{Config: desktopTunProfile, Tun: &enabled})
			if !start.OK || !tunActive() || probe.opens != 2 || probe.closes != 1 || part == "guard" && probe.guardCloses != 3 {
				t.Fatalf("重连未创建新网卡：%+v，网卡 %+v", start, probe)
			}
		})
	}
}

func TestDesktopTunRollbackFailureReleasesLocalListeners(t *testing.T) {
	e, probe := startDesktopTunProbe(t)
	port := e.port
	addresses := []string{fmt.Sprintf("127.0.0.1:%d", port)}
	if e.dnsListener != nil {
		addresses = append(addresses, e.dnsListener.address)
	}
	enabled := true
	probe.openErr = failure("TUN_START_FAILED", "模拟网卡创建失败", true)
	reply := featureCall(t, e, "core.start", StartOptions{
		Config: "ipv6: true\nrules: ['MATCH,DIRECT']\n", SwitchProfile: true, ConfirmReconnect: true,
		Tun: &enabled, Port: &port,
	})
	if reply.OK || reply.Error.Code != "RESTORE_FAILED" || e.state != "error" || probe.opens != 3 || tunActive() {
		t.Fatalf("未触发新旧配置先后建卡失败：%+v，网卡 %+v", reply, probe)
	}
	if e.current != nil || len(e.localListeners) != 0 || e.dnsListener != nil {
		t.Fatal("回退失败后残留旧配置或监听")
	}
	// 检查系统端口也已经释放，避免只清掉内存中的句柄。
	for _, addr := range addresses {
		tcp, err := net.Listen("tcp4", addr)
		if err != nil {
			t.Fatalf("TCP %s 未释放：%v", addr, err)
		}
		tcp.Close()
		udp, err := net.ListenPacket("udp4", addr)
		if err != nil {
			t.Fatalf("UDP %s 未释放：%v", addr, err)
		}
		udp.Close()
	}
	probe.openErr = nil
	retry := featureCall(t, e, "core.start", StartOptions{Config: desktopTunProfile, Port: &port, Tun: &enabled})
	if !retry.OK || e.port != port || !tunActive() || probe.opens != 4 {
		t.Fatalf("原端口重试失败：%+v，网卡 %+v", retry, probe)
	}
}
