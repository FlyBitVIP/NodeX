package coreadapter

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"time"

	"github.com/tailscale/wf"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const tunGuardName = "Nodex TUN"

type tunGuardPolicy struct {
	tunnelLUID uint64
	local      []netip.Prefix
	core       string
	rdpHost    string
	rdpPort    uint16
	rdpClients []string
}

// 防护仅匹配新建虚拟接口的 LUID。LUID 与网卡绑定，切换网络或新增物理地址时
// 无需重新枚举物理地址，新网卡也处于防护范围内。
func windowsTunPolicy(device string, local []netip.Prefix) (tunGuardPolicy, error) {
	var p tunGuardPolicy
	card, err := net.InterfaceByName(device)
	if err != nil {
		return p, err
	}
	row := windows.MibIfRow2{InterfaceIndex: uint32(card.Index)}
	if err := windows.GetIfEntry2Ex(windows.MibIfEntryNormalWithoutStatistics, &row); err != nil {
		return p, err
	}
	if row.InterfaceLuid == 0 || row.InterfaceAndOperStatusFlags&1 != 0 {
		return p, fmt.Errorf("未识别到虚拟接口 %s", device)
	}
	p.tunnelLUID = row.InterfaceLuid
	p.local = local
	exe, err := os.Executable()
	if err != nil {
		return p, err
	}
	if p.core, err = wf.AppID(exe); err != nil {
		return p, err
	}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return p, err
	}
	if p.rdpHost, err = wf.AppID(filepath.Join(system, "svchost.exe")); err != nil {
		return p, err
	}
	p.rdpPort = windowsRDPPort()
	// 只放行受保护安装目录的远程桌面客户端。不能按可伪造的进程名或远端端口放行。
	clients := []string{filepath.Join(system, "mstsc.exe")}
	if root, err := windows.GetSystemWindowsDirectory(); err == nil {
		clients = append(clients, filepath.Join(root, "SysWOW64", "mstsc.exe"))
	}
	for _, folder := range []*windows.KNOWNFOLDERID{windows.FOLDERID_ProgramFiles, windows.FOLDERID_ProgramFilesX86} {
		if dir, err := windows.KnownFolderPath(folder, 0); err == nil {
			clients = append(clients, filepath.Join(dir, "Remote Desktop", "msrdc.exe"))
		}
	}
	for _, path := range clients {
		if app, err := wf.AppID(path); err == nil {
			p.rdpClients = append(p.rdpClients, app)
		}
	}
	return p, nil
}

func windowsRDPPort() uint16 {
	const key = "SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp"
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, key, registry.QUERY_VALUE)
	if err == nil {
		defer k.Close()
		if port, _, err := k.GetIntegerValue("PortNumber"); err == nil && port > 0 && port <= 65535 {
			return uint16(port)
		}
	}
	return 3389
}

// 同一私有子层中优先匹配例外，使用软许可，其他防火墙的限制仍然有效。
// 只在出站连接授权层处理 TCP/UDP。显式绑定物理网卡的 ICE、TURN、媒体连接均会被拒绝，
// 应用可继续尝试走 TUN 的候选。经内核按规则选择 DIRECT 的连接由内核自身发起。
func (p tunGuardPolicy) rules() []*wf.Rule {
	var rules []*wf.Rule
	eq := func(field wf.FieldID, value any) *wf.Match {
		return &wf.Match{Field: field, Op: wf.MatchTypeEqual, Value: value}
	}
	for _, layer := range []wf.LayerID{wf.LayerALEAuthConnectV4, wf.LayerALEAuthConnectV6} {
		permit := func(name string, conditions ...*wf.Match) {
			rules = append(rules, &wf.Rule{
				Layer: layer, Name: tunGuardName + " " + name, Conditions: conditions,
				Action: wf.ActionPermit, Weight: 2,
			})
		}
		permit("tunnel", eq(wf.FieldIPLocalInterface, p.tunnelLUID))
		permit("core", eq(wf.FieldALEAppID, p.core))
		permit("loopback", &wf.Match{Field: wf.FieldFlags, Op: wf.MatchTypeFlagsAllSet, Value: wf.ConditionFlagIsLoopback})
		// 复用已排除 Fake-IP 子网的局域网路由。只看目的地址，物理网卡的源地址通常也在私网。
		for _, prefix := range p.local {
			if prefix.Addr().Is4() == (layer == wf.LayerALEAuthConnectV4) {
				permit("LAN", eq(wf.FieldIPRemoteAddress, prefix))
			}
		}
		// 不接管入站监听。策略变更引发出站重新授权时仍放行远程桌面服务的回包。
		permit("RDP host", eq(wf.FieldALEAppID, p.rdpHost), eq(wf.FieldIPLocalPort, p.rdpPort))
		for _, app := range p.rdpClients {
			permit("RDP client", eq(wf.FieldALEAppID, app))
		}
		for _, protocol := range []wf.IPProto{wf.IPProtoUDP, wf.IPProtoTCP} {
			rules = append(rules, &wf.Rule{
				Layer: layer, Name: tunGuardName + " prevent bypass",
				Conditions: []*wf.Match{eq(wf.FieldIPProtocol, protocol)},
				Action:     wf.ActionBlock, Weight: 1,
			})
		}
	}
	return rules
}

// 所有规则在同一事务内建立，任一条件不受系统支持即整批撤销。
// 使用动态会话，内核异常退出时 Windows 也会回收整个子层。
func startTunGuard(device string, local []netip.Prefix) (io.Closer, error) {
	p, err := windowsTunPolicy(device, local)
	if err != nil {
		return nil, err
	}
	s, err := wf.New(&wf.Options{Name: tunGuardName, Dynamic: true, TransactionStartTimeout: 5 * time.Second})
	if err != nil {
		return nil, err
	}
	rules := p.rules()
	if err := installTunRules(s, rules); err != nil {
		return nil, errors.Join(err, s.Close())
	}
	return &windowsTunGuard{session: s, layer: rules[0].Sublayer, verify: verifyTunGuardRemoved}, nil
}

// wf.Session.Close 即使失败也会把内部句柄置零，再调用只会返回 nil。
// 重试清理时通过新会话查询私有子层，确认旧会话已释放资源。
// 开关和重试均由 tunState 的互斥锁串行化。
type windowsTunGuard struct {
	session io.Closer
	layer   wf.SublayerID
	verify  func(wf.SublayerID) error
	failed  error
}

func (g *windowsTunGuard) Close() error {
	if g.session != nil {
		g.failed = g.session.Close()
		g.session = nil
	} else if g.failed != nil {
		g.failed = g.verify(g.layer)
	}
	if g.failed != nil {
		return failure("TUN_GUARD_RESTART_REQUIRED", "无法确认虚拟网卡防护已撤销，请通过托盘退出并重新启动 Nodex："+g.failed.Error(), true)
	}
	return nil
}

func verifyTunGuardRemoved(id wf.SublayerID) error {
	s, err := wf.New(&wf.Options{Name: tunGuardName + " cleanup check", Dynamic: true})
	if err != nil {
		return err
	}
	layers, err := s.Sublayers()
	if err = errors.Join(err, s.Close()); err != nil {
		return err
	}
	for _, layer := range layers {
		if layer.ID == id {
			return errors.New("防护子层仍在使用")
		}
	}
	return nil
}

func installTunRules(s *wf.Session, rules []*wf.Rule) error {
	tx, err := s.BeginTransaction()
	if err != nil {
		return err
	}
	defer tx.Abort()
	id, err := windows.GenerateGUID()
	if err != nil {
		return err
	}
	layer := &wf.Sublayer{ID: wf.SublayerID(id), Name: tunGuardName, Weight: 0xffff}
	if err := s.AddSublayer(layer); err != nil {
		return err
	}
	for _, rule := range rules {
		id, err := windows.GenerateGUID()
		if err != nil {
			return err
		}
		rule.Sublayer = layer.ID
		rule.ID = wf.RuleID(id)
		if err := s.AddRule(rule); err != nil {
			return fmt.Errorf("%s (%v): %w", rule.Name, rule.Layer, err)
		}
	}
	return tx.Commit()
}
