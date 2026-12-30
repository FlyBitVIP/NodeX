package coreadapter

import (
	"errors"
	"net"
	"net/netip"
	"os"
	"testing"
	"time"

	"github.com/tailscale/wf"
	"golang.org/x/sys/windows"
)

// 根据实际提交给 WFP 的字段和子层内权重核对策略，避免测试只覆盖单独的地址判断函数。
func TestWindowsTunGuardRules(t *testing.T) {
	local, err := tunRouteExclusions(map[string]any{
		"enable": true, "enhanced-mode": "fake-ip", "fake-ip-range": "10.22.0.1/16",
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	p := tunGuardPolicy{tunnelLUID: 12, local: local, core: "core", rdpHost: "host", rdpPort: 3395, rdpClients: []string{"mstsc"}}
	rules := p.rules()
	for _, rule := range rules {
		if rule.Persistent || rule.HardAction || rule.BootTime ||
			(rule.Layer != wf.LayerALEAuthConnectV4 && rule.Layer != wf.LayerALEAuthConnectV6) {
			t.Fatalf("不能永久改变防火墙或干预入站监听: %v", rule)
		}
	}
	for _, tc := range []struct {
		name, app, addr string
		luid            uint64
		src, dst        uint16
		block           bool
	}{
		{"物理网卡 STUN", "app", "192.0.2.20", 3, 40000, 3478, true},
		{"物理网卡 TURN", "app", "2001:db8::2", 3, 40000, 443, true},
		{"新增网卡随机媒体端口", "app", "192.0.2.21", 20, 40000, 49152, true},
		{"TUN v4", "app", "192.0.2.20", 12, 40000, 3478, false},
		{"TUN v6", "app", "2001:db8::2", 12, 40000, 443, false},
		{"物理接口上的 Fake-IP", "app", "10.22.8.9", 3, 40000, 443, true},
		{"局域网", "app", "10.23.8.9", 3, 40000, 443, false},
		{"IPv6 内网", "app", "fd12::12", 3, 40000, 3478, false},
		{"链路本地", "app", "fe80::1", 3, 40000, 5000, false},
		{"本地代理", "app", "127.0.0.1", 1, 40000, 7890, false},
		{"本机地址回环", "app", "192.0.2.2", 3, 40000, 9999, false},
		{"内核出站", "core", "192.0.2.20", 3, 40000, 8443, false},
		{"远程桌面服务", "host", "192.0.2.20", 3, 3395, 50000, false},
		{"普通系统服务", "host", "192.0.2.20", 3, 50000, 443, true},
		{"远程桌面客户端", "mstsc", "2001:db8::2", 3, 40000, 443, false},
		{"冒用本地监听端口", "app", "192.0.2.20", 3, 3395, 443, true},
		{"冒用远程 RDP 端口", "app", "192.0.2.20", 3, 40000, 3389, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ip := netip.MustParseAddr(tc.addr)
			layer := wf.LayerALEAuthConnectV6
			if ip.Is4() {
				layer = wf.LayerALEAuthConnectV4
			}
			for _, proto := range []wf.IPProto{wf.IPProtoTCP, wf.IPProtoUDP} {
				fields := map[wf.FieldID]any{
					wf.FieldALEAppID: tc.app, wf.FieldIPProtocol: proto, wf.FieldIPLocalInterface: tc.luid,
					wf.FieldIPLocalPort: tc.src, wf.FieldIPRemotePort: tc.dst,
				}
				var best *wf.Rule
			nextRule:
				for _, rule := range rules {
					if rule.Layer != layer || (best != nil && best.Weight >= rule.Weight) {
						continue
					}
					for _, match := range rule.Conditions {
						switch match.Field {
						case wf.FieldIPRemoteAddress:
							if !match.Value.(netip.Prefix).Contains(ip) {
								continue nextRule
							}
						case wf.FieldFlags:
							if match.Op != wf.MatchTypeFlagsAllSet || match.Value != wf.ConditionFlagIsLoopback || tc.addr != "192.0.2.2" {
								continue nextRule
							}
						default:
							if match.Op != wf.MatchTypeEqual || fields[match.Field] != match.Value {
								continue nextRule
							}
						}
					}
					best = rule
				}
				if best == nil || (best.Action == wf.ActionBlock) != tc.block {
					t.Errorf("%v 期望阻断=%t，命中 %v", proto, tc.block, best)
				}
			}
		})
	}
}

type tunCloseProbe struct {
	calls int
	err   error
}

func (c *tunCloseProbe) Close() error { c.calls++; return c.err }

func TestWindowsTunGuardClose(t *testing.T) {
	nic, guard := &tunCloseProbe{err: errors.New("busy")}, &tunCloseProbe{}
	device := &guardedTun{listener: nic, guard: guard}
	if !errors.Is(device.Close(), nic.err) || guard.calls != 1 {
		t.Fatal("网卡异常时也必须撤销防护")
	}
	nic.err = nil
	if device.Close() != nil || device.Close() != nil || nic.calls != 2 || guard.calls != 1 {
		t.Fatal("只重试失败项")
	}
}

// 本机集成测试只读已有的 Nodex 网卡，所有阻断条件额外限定在此测试程序的完整路径。
// 不启动/停止 TUN，不写入永久规则，不改变远程桌面或其他程序的授权结果。
func TestWindowsTunGuardIntegration(t *testing.T) {
	if os.Getenv("NODEX_TEST_TUN_WFP") != "1" {
		t.Skip("需要 Windows 管理员和运行中的 Nodex TUN")
	}
	local, err := tunRouteExclusions(nil, true)
	if err != nil {
		t.Fatal(err)
	}
	p, err := windowsTunPolicy("nodex", local)
	if err != nil {
		t.Fatal(err)
	}
	app := p.core
	if app == "" {
		t.Fatal("测试程序路径为空")
	}
	// 只向本机已分配的地址发送。先确认没有过滤时可通信，实测后还要确认动态会话确实撤销。
	addrs := []string{"127.0.0.1:0", "[::1]:0"}
	if uplink := windowsDefaultUplink(windows.AF_INET, ""); uplink.name != "" {
		card, err := net.InterfaceByName(uplink.name)
		if err != nil {
			t.Fatal(err)
		}
		ips, err := card.Addrs()
		if err != nil {
			t.Fatal(err)
		}
		for _, address := range ips {
			if ip, ok := address.(*net.IPNet); ok && ip.IP.To4() != nil && ip.IP.IsPrivate() {
				addrs = append(addrs, net.JoinHostPort(ip.IP.String(), "0"))
				t.Logf("显式绑定物理接口 %d 进行本机自测", card.Index)
				break
			}
		}
	}
	checkTunTestLoopback(t, addrs, false)
	// 分别只保留一种允许条件，确保每一个例外都能独立生效。
	for _, scenario := range []string{"blocked", "loopback", "local", "core", "tunnel", "rollback"} {
		t.Run(scenario, func(t *testing.T) {
			s, err := wf.New(&wf.Options{Name: "Nodex scoped WFP test", Dynamic: true, TransactionStartTimeout: 2 * time.Second})
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			targets := addrs
			if scenario == "tunnel" || scenario == "loopback" {
				targets = addrs[:2]
			}
			var scoped []*wf.Rule
			for _, r := range p.rules() {
				if r.Action == wf.ActionBlock {
					r.Conditions = append(r.Conditions, &wf.Match{Field: wf.FieldALEAppID, Op: wf.MatchTypeEqual, Value: app})
				} else {
					switch r.Conditions[0].Field {
					case wf.FieldALEAppID:
						if r.Conditions[0].Value == app && scenario != "core" {
							continue
						}
					case wf.FieldFlags:
						if scenario != "loopback" {
							continue
						}
					case wf.FieldIPRemoteAddress:
						if scenario != "local" {
							continue
						}
					case wf.FieldIPLocalInterface:
						if scenario == "tunnel" {
							var loop windows.MibIfRow2
							loop.InterfaceIndex = 1
							if err := windows.GetIfEntry2Ex(windows.MibIfEntryNormalWithoutStatistics, &loop); err != nil || loop.Type != windows.IF_TYPE_SOFTWARE_LOOPBACK {
								t.Fatalf("回环接口: %v", err)
							}
							r.Conditions[0].Value = loop.InterfaceLuid
						}
					}
				}
				scoped = append(scoped, r)
			}
			if scenario == "rollback" {
				// 阻断规则后追加非法字段，验证整个事务失败且原有连接不受影响。
				scoped = append(scoped, &wf.Rule{
					Layer: wf.LayerALEAuthConnectV4, Name: "invalid", Action: wf.ActionPermit,
					Conditions: []*wf.Match{{Field: wf.FieldIPLocalPort, Value: "invalid"}},
				})
				if err := installTunRules(s, scoped); err == nil {
					t.Fatal("非法字段应阻止提交")
				}
				checkTunTestLoopback(t, targets, false)
				return
			}
			if err := installTunRules(s, scoped); err != nil {
				t.Fatal(err)
			}
			t.Logf("已提交 %d 条隔离规则", len(scoped))
			checkTunTestLoopback(t, targets, scenario == "blocked")
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			checkTunTestLoopback(t, targets, false)
		})
	}
}

func checkTunTestLoopback(t *testing.T, targets []string, blocked bool) {
	t.Helper()
	for _, addr := range targets {
		l, err := net.Listen("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		dialer := net.Dialer{LocalAddr: &net.TCPAddr{IP: l.Addr().(*net.TCPAddr).IP}, Timeout: time.Second}
		c, err := dialer.Dial("tcp", l.Addr().String())
		if c != nil {
			c.Close()
		}
		l.Close()
		if (blocked && !errors.Is(err, windows.WSAEACCES)) || (!blocked && err != nil) {
			t.Errorf("TCP %s 期望阻断=%t，错误 %v", addr, blocked, err)
		}
		u, err := net.ListenPacket("udp", addr)
		if err != nil {
			t.Fatal(err)
		}
		if err := u.SetDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		// UDP 的 sendto 可以成功返回后再被 WFP 丢弃。以接收端是否真正收到探测为准，
		// 只接受明确拒绝或成功发送后的读取超时，写超时和其他网络错误仍算测试失败。
		_, err = u.WriteTo([]byte("probe"), u.LocalAddr())
		denied := errors.Is(err, windows.WSAEACCES)
		if err == nil {
			var b [16]byte
			var n int
			n, _, err = u.ReadFrom(b[:])
			denied = errors.Is(err, os.ErrDeadlineExceeded)
			if err == nil && string(b[:n]) != "probe" {
				t.Errorf("UDP 回环探测内容不匹配")
			}
		}
		u.Close()
		if (blocked && !denied) || (!blocked && err != nil) {
			t.Errorf("UDP %s 期望阻断=%t，错误 %v", addr, blocked, err)
		}
	}
}

// 模拟 wf 库销毁句柄后第二次 Close 无条件成功。重试必须读回子层，不能重建防护。
func TestWindowsTunGuardLostHandle(t *testing.T) {
	session := &tunCloseProbe{err: errors.New("模拟关闭失败")}
	checks := 0
	id := wf.SublayerID(windows.GUID{Data1: 91})
	guard := &windowsTunGuard{session: session, layer: id, verify: func(actual wf.SublayerID) error {
		checks++
		if actual != id {
			t.Fatal("核对了错误的子层")
		}
		if checks < 3 {
			return errors.New("仍在使用")
		}
		return nil
	}}
	tunState.Lock()
	tunState.listener = &guardedTun{listener: &tunCloseProbe{}, guard: guard}
	tunState.Unlock()
	t.Cleanup(func() {
		tunState.Lock()
		tunState.pendingGuard = nil
		tunState.listener = nil
		tunState.Unlock()
	})
	if err := stopTun(); err == nil || err.(*APIError).Code != "TUN_GUARD_RESTART_REQUIRED" || tunActive() {
		t.Fatalf("未报告动态防护清理失败：%v", err)
	}
	session.err = nil
	if err := stopTun(); err == nil || session.calls != 1 || checks != 1 {
		t.Fatalf("错误使用已失效的会话：%v", err)
	}
	// 仍无法确认时，真正的宿主退出必须能结束进程，由 Windows 回收动态会话。
	e := NewEngine()
	e.dataDir = t.TempDir()
	e.systemProxySetter = func(bool, int) error { return nil }
	if err := e.ShutdownDesktop(); err != nil || !e.desktopExited || checks != 2 {
		t.Fatalf("动态会话阻止宿主退出：%v", err)
	}
	if err := stopTun(); err != nil || checks != 3 || session.calls != 1 || tunState.pendingGuard != nil {
		t.Fatalf("子层撤销后未正常释放：%v", err)
	}
}
