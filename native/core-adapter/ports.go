package coreadapter

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"sync"

	"github.com/metacubex/mihomo/config"
	httpin "github.com/metacubex/mihomo/listener/http"
	"github.com/metacubex/mihomo/listener/mixed"
	"github.com/metacubex/mihomo/listener/socks"
	"github.com/metacubex/mihomo/tunnel"
	appconfig "nodex/core-adapter/config"
)

type PortSettings appconfig.Ports

type portBinding struct {
	name string
	port int
	udp  bool
}

func (p PortSettings) bindings() []portBinding {
	return []portBinding{
		{"mixed", p.Mixed, true},
		{"http", p.HTTP, false},
		{"socks", p.Socks, true},
		{"redir", p.Redir, false},
		{"tproxy", p.TProxy, true},
	}
}

var redirAccessOnce sync.Once
var redirAccessible bool

func redirPortsSupported() bool {
	if runtime.GOOS == "linux" {
		return true
	}
	if runtime.GOOS != "darwin" {
		return false
	}
	redirAccessOnce.Do(func() {
		f, err := os.Open("/dev/pf")
		if err == nil {
			f.Close()
			redirAccessible = true
		}
	})
	return redirAccessible
}

func tproxyPortsSupported() bool { return runtime.GOOS == "linux" }

func validatePorts(p PortSettings) error {
	seen := map[int]string{}
	for _, v := range p.bindings() {
		if v.port < 0 || v.port > 65535 {
			return failure("INVALID_PORT", v.name+" 端口必须为 0～65535 的整数", false)
		}
		if v.port == 0 {
			continue
		}
		if old, ok := seen[v.port]; ok {
			return failure("INVALID_PORT", fmt.Sprintf("%s 与 %s 不能使用同一个非零端口", old, v.name), false)
		}
		seen[v.port] = v.name
		if v.name == "redir" && !redirPortsSupported() {
			return failure("UNSUPPORTED_CAPABILITY", "当前运行环境不支持 Redir 或无 /dev/pf 权限，请保持端口为 0", false)
		}
		if v.name == "tproxy" && !tproxyPortsSupported() {
			return failure("UNSUPPORTED_CAPABILITY", "当前运行环境不支持 TProxy，请保持端口为 0", false)
		}
	}
	return nil
}

func configPorts(cfg *config.Config) PortSettings {
	if cfg == nil {
		return PortSettings{}
	}
	g := cfg.General
	return PortSettings{Mixed: g.MixedPort, HTTP: g.Port, Socks: g.SocksPort, Redir: g.RedirPort, TProxy: g.TProxyPort}
}

func (p PortSettings) proxyPort() int {
	if p.Mixed > 0 {
		return p.Mixed
	}
	return p.HTTP
}

func (e *Engine) systemProxyPortLocked() int {
	if e.current != nil {
		return configPorts(e.current).proxyPort()
	}
	return 0
}

func (e *Engine) configureSystemProxyLocked(enabled bool) error {
	port := e.systemProxyPortLocked()
	if enabled && port == 0 {
		return failure("SYSTEM_PROXY_PORT_DISABLED", "Mixed 与 HTTP 端口均已禁用，不能设置系统代理", false)
	}
	if e.systemProxySetter != nil {
		return e.systemProxySetter(enabled, port)
	}
	return e.setPlatformProxyLocked(enabled, port)
}

// 探测和实际绑定必须使用相同的地址，否则切换局域网访问时可能漏掉端口冲突。
func (e *Engine) listenerHostLocked() string {
	if e.allowLAN {
		return "0.0.0.0"
	}
	return "127.0.0.1"
}

// 校验和启动共用同一个候选端口。移除订阅的端口覆盖后应回到当前设置，
// 不能把旧订阅的 mixed-port 沿用到下一份配置。
func (e *Engine) mixedPortLocked(settings CoreSettings) int {
	if settings.PortsConfigured || e.appliedSettings.hasProfilePort() {
		return settings.Ports.Mixed
	}
	return e.port
}

func (e *Engine) startPortLocked(settings CoreSettings, explicit *int) (int, *PortFallback, error) {
	desired := e.mixedPortLocked(settings)
	if explicit != nil {
		if *explicit < 0 || *explicit > 65535 {
			return 0, nil, failure("INVALID_PORT", "监听端口必须在 0～65535 之间，0 表示禁用", false)
		}
		desired = *explicit
	}
	// preflightPortsLocked 区分活动监听的归属，跳过内核已占用的端口。
	if e.state == "running" || desired <= 0 {
		return desired, nil, nil
	}
	// 仅默认回环端口允许自动换号。显式端口和对局域网开放的端口必须保持约定值。
	automatic := explicit == nil && !settings.PortsConfigured && !e.allowLAN
	port, err := chooseListenPort(e.listenerHostLocked(), desired, automatic)
	if err != nil {
		label := "本地代理端口"
		if !automatic {
			label = fmt.Sprintf("本地端口 %d", desired)
		}
		return 0, nil, e.listenerFailure("PORT_IN_USE", label, err)
	}
	if port != desired {
		return port, &PortFallback{Requested: desired, Actual: port}, nil
	}
	return port, nil, nil
}

// 重建前探测新端口，跳过当前内核已持有的同一 TCP/UDP 端口。
func (e *Engine) preflightPortsLocked(candidate PortSettings) error {
	if err := validatePorts(candidate); err != nil {
		return err
	}
	ownedTCP, ownedUDP := map[int]bool{}, map[int]bool{}
	if e.state == "running" {
		for _, v := range configPorts(e.current).bindings() {
			if v.port > 0 {
				ownedTCP[v.port] = true
				if v.udp {
					ownedUDP[v.port] = true
				}
			}
		}
	}
	host := e.listenerHostLocked()
	for _, v := range candidate.bindings() {
		if v.port == 0 {
			continue
		}
		address := net.JoinHostPort(host, fmt.Sprint(v.port))
		if !ownedTCP[v.port] {
			ln, err := net.Listen("tcp", address)
			if err != nil {
				return e.listenerFailure("PORT_IN_USE", fmt.Sprintf("%s 端口 %d", v.name, v.port), err)
			}
			ln.Close()
		}
		if v.udp && !ownedUDP[v.port] {
			pc, err := net.ListenPacket("udp", address)
			if err != nil {
				return e.listenerFailure("PORT_IN_USE", fmt.Sprintf("%s UDP 端口 %d", v.name, v.port), err)
			}
			pc.Close()
		}
	}
	return nil
}

func (e *Engine) startLocalListenersLocked(cfg *config.Config) error {
	host := e.listenerHostLocked()
	opened := []io.Closer{}
	defer func() {
		for _, ln := range opened {
			_ = ln.Close()
		}
	}()
	open := func(port int, tcp func(string) (io.Closer, error), udp func(string) (io.Closer, error)) error {
		if port == 0 {
			return nil
		}
		address := net.JoinHostPort(host, fmt.Sprint(port))
		ln, err := tcp(address)
		if err != nil {
			return err
		}
		opened = append(opened, ln)
		if udp != nil {
			pc, err := udp(address)
			if err != nil {
				return err
			}
			opened = append(opened, pc)
		}
		return nil
	}
	ports := configPorts(cfg)
	var err error
	if err = open(ports.Mixed, func(a string) (io.Closer, error) { return mixed.New(a, tunnel.Tunnel) }, func(a string) (io.Closer, error) { return socks.NewUDP(a, tunnel.Tunnel) }); err == nil {
		err = open(ports.HTTP, func(a string) (io.Closer, error) { return httpin.New(a, tunnel.Tunnel) }, nil)
	}
	if err == nil {
		err = open(ports.Socks, func(a string) (io.Closer, error) { return socks.New(a, tunnel.Tunnel) }, func(a string) (io.Closer, error) { return socks.NewUDP(a, tunnel.Tunnel) })
	}
	if err == nil {
		err = openTransparentListeners(ports, host, &opened)
	}
	if err != nil {
		if api, ok := err.(*APIError); ok {
			return failure("LISTEN_FAILED", api.Message, true)
		}
		label := "本地代理端口"
		var op *net.OpError
		if errors.As(err, &op) && op.Addr != nil {
			label = "本地代理地址 " + op.Addr.String()
		}
		return e.listenerFailure("LISTEN_FAILED", label, err)
	}
	e.localListeners = opened
	opened = nil
	return nil
}
