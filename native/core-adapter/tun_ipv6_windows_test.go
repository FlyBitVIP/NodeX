package coreadapter

import (
	"fmt"
	"io"
	"net/netip"
	"testing"

	LC "github.com/metacubex/mihomo/listener/config"
	tun "github.com/metacubex/sing-tun"
)

func TestWindowsTunAddressFamilies(t *testing.T) {
	// 让测试机没有公网 IPv6 地址时也能覆盖双栈配置。系统能力探测失败的分支单独验证。
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1")
	e := featureEngine(t, "ipv6: false\nrules: ['MATCH,DIRECT']\n")
	on, off := true, false
	for _, tc := range []struct {
		name     string
		ipv6     bool
		dns6     bool
		override *bool
		want6    bool
	}{
		{"全部关闭", false, false, nil, false},
		{"只开 DNS 不能接管 IPv6", false, true, nil, false},
		{"只关 AAAA 不影响地址族", true, false, nil, true},
		{"双栈", true, true, nil, true},
		{"用户覆写关闭", true, true, &off, false},
		{"用户覆写开启", false, false, &on, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			settings := e.appliedSettings
			settings.IPv6 = tc.override
			input := fmt.Sprintf("ipv6: %t\ndns: {ipv6: %t}\nrules: ['MATCH,DIRECT']\n", tc.ipv6, tc.dns6)
			data, _, err := e.normalizeSettings(input, e.mode, false, e.port, settings)
			if err != nil {
				t.Fatal(err)
			}
			cfg, err := parseCoreConfig(data)
			if err != nil {
				t.Fatal(err)
			}
			defer closeConfigProviders(cfg)
			opts := runtimeDesktopTunOptions(settings.Tun, cfg.General)
			if cfg.General.IPv6 != tc.want6 || (len(opts.Inet6Address) > 0) != tc.want6 ||
				len(opts.Inet4Address) != 1 || opts.Inet4Address[0].String() != "198.18.0.1/30" {
				t.Fatalf("内核与网卡地址不一致：ipv6=%t v4=%v v6=%v", cfg.General.IPv6, opts.Inet4Address, opts.Inet6Address)
			}
			// 按 sing_tun.New 的地址族划分调用实际的 sing-tun 路由、DNS 生成逻辑。
			plan := tun.Options{AutoRoute: opts.AutoRoute, Inet4Address: opts.Inet4Address, Inet6Address: opts.Inet6Address}
			for _, p := range opts.RouteExcludeAddress {
				if p.Addr().Is4() {
					plan.Inet4RouteExcludeAddress = append(plan.Inet4RouteExcludeAddress, p)
				} else {
					plan.Inet6RouteExcludeAddress = append(plan.Inet6RouteExcludeAddress, p)
				}
			}
			routes, err := plan.BuildAutoRouteRanges(false)
			if err != nil {
				t.Fatal(err)
			}
			var public4, public6 bool
			for _, p := range routes {
				if !tc.want6 && p.Addr().Is6() || p.Contains(netip.MustParseAddr("192.168.1.1")) {
					t.Fatalf("不应安装路由 %v", p)
				}
				public4 = public4 || p.Contains(netip.MustParseAddr("1.1.1.1"))
				public6 = public6 || p.Contains(netip.MustParseAddr("240e::1"))
			}
			dns6, err := plan.Inet6DNSAddress()
			if err != nil || !public4 || public6 != tc.want6 || (len(dns6) > 0) != tc.want6 {
				t.Fatalf("路由或 DNS 不匹配：v4=%t v6=%t DNS6=%v err=%v", public4, public6, dns6, err)
			}
			cfg.General.Tun.Inet6Address = nil
			if len(runtimeDesktopTunOptions(settings.Tun, cfg.General).Inet6Address) != 0 {
				t.Fatal("系统检查已取消的 IPv6 地址不能被宿主重新加上")
			}
		})
	}
}

func TestWindowsTunFamilyLifecycle(t *testing.T) {
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1")
	e := featureEngine(t, "ipv6: false\nrules: ['MATCH,DIRECT']\n")
	target := startEcho(t)
	port := e.port
	original := connectSocks(t, target, port)
	defer original.Close()
	assertEcho(t, original, "启动前")

	// 仅替代需要管理员权限的设备创建和防火墙，保留真实引擎、路由、订阅切换和代理监听。
	var opens, closes int
	var fail bool
	start := func() error {
		e.mu.Lock()
		defer e.mu.Unlock()
		return e.startDesktopTunLocked(func(o LC.Tun, _ tunBackend) (io.Closer, error) {
			opens++
			if e.current.General.IPv6 != (len(o.Inet6Address) > 0) {
				t.Fatalf("实际创建参数与运行配置不符：%v", o.Inet6Address)
			}
			if fail {
				return nil, failure("TUN_START_FAILED", "set ipv6 address: Element not found.", true)
			}
			return desktopTestTun(func() error { closes++; return nil }), nil
		})
	}
	stop := func() {
		if reply := featureCall(t, e, "core.tun", map[string]bool{"enabled": false}); !reply.OK || tunActive() {
			t.Fatalf("关闭失败：%v", reply.Error)
		}
	}
	for i := 0; i < 2; i++ {
		if err := start(); err != nil || !tunActive() {
			t.Fatalf("第 %d 次创建失败：%v", i+1, err)
		}
		if i == 0 {
			stop()
		}
	}
	switchTo := func(ipv6, dns6 bool) Reply {
		config := fmt.Sprintf("ipv6: %t\ndns: {ipv6: %t}\nrules: ['MATCH,DIRECT']\n", ipv6, dns6)
		return featureCall(t, e, "core.start", StartOptions{Config: config, SwitchProfile: true, HotReloadOnly: true})
	}
	if reply := switchTo(false, true); !reply.OK || opens != 2 || closes != 1 {
		t.Fatalf("只改变 DNS 时不应重建网卡：%v", reply.Error)
	}
	if reply := switchTo(true, true); reply.OK || reply.Error.Code != "HOT_RELOAD_UNAVAILABLE" || e.current.General.IPv6 || !tunActive() {
		t.Fatalf("不能在 IPv4 网卡上直接热切换到双栈：%+v", reply)
	}
	assertEcho(t, original, "拒绝不兼容的热切换后")
	stop()
	if reply := switchTo(true, true); !reply.OK {
		t.Fatalf("未启用网卡时应允许热切换：%v", reply.Error)
	}
	fail = true
	if err := start(); err == nil || tunActive() || e.port != port {
		t.Fatalf("设备创建失败后未保持代理：%v", err)
	}
	assertEcho(t, original, "写入失败后旧连接")
	next := connectSocks(t, target, port)
	assertEcho(t, next, "写入失败后新连接")
	next.Close()

	handoff, err := e.ExportHandoff()
	if err != nil {
		t.Fatal(err)
	}
	if reply := featureCall(t, e, "core.stop", nil); !reply.OK {
		t.Fatal(reply.Error)
	}
	if _, err = e.RestoreHandoff(handoff); err != nil {
		t.Fatal(err)
	}
	fail = false
	if err := start(); err != nil || !e.current.General.IPv6 || !tunActive() {
		t.Fatalf("重启后双栈网卡未恢复：%v", err)
	}
	if reply := switchTo(false, false); reply.OK || reply.Error.Code != "HOT_RELOAD_UNAVAILABLE" || !e.current.General.IPv6 {
		t.Fatalf("切回 IPv4 应要求重建双栈网卡：%+v", reply)
	}
	stop()
	if opens != 4 || closes != 3 {
		t.Fatalf("设备创建和清理次数异常：%d/%d", opens, closes)
	}
}
