package coreadapter

import (
	"context"
	"net"
	"net/netip"
	"runtime"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
)

// 应用持有监听 socket 并检查绑定结果。Mihomo 的 ReCreateServer 异步执行，不返回绑定错误。
type ownedDNSListener struct {
	address              string
	tcp                  net.Listener
	udp                  net.PacketConn
	tcpServer, udpServer *D.Server
	service              atomic.Pointer[dnsListenerService]
}

type dnsListenerService struct{ resolver.Service }

func effectiveDNSListen(settings CoreSettings) string {
	if text, ok := settings.DNS["listen"].(string); ok && text != "" {
		return text
	}
	if runtime.GOOS == "windows" {
		return appDefaults.WindowsDNSListen
	}
	return ""
}

func validateDNSListen(value any) error {
	text, ok := value.(string)
	if !ok {
		return dnsSettingError("listen", "必须为 IP:端口字符串")
	}
	host, port, err := net.SplitHostPort(text)
	if err != nil {
		return dnsSettingError("listen", "必须为 IP:端口，端口 0 表示禁用")
	}
	if _, err := netip.ParseAddr(host); err != nil {
		return dnsSettingError("listen", "必须使用明确 IP 地址，不能使用域名")
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 0 || number > 65535 {
		return dnsSettingError("listen", "端口必须在 0～65535 之间")
	}
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" && number != 0 {
		return failure("UNSUPPORTED_DNS_LISTENER", "当前平台 DNS 由系统 TUN/PacketFlow 管理，不支持额外 DNS 监听", false)
	}
	return nil
}

func dnsListenDisabled(address string) bool {
	if address == "" {
		return true
	}
	_, port, err := net.SplitHostPort(address)
	number, parseErr := strconv.Atoi(port)
	return err == nil && parseErr == nil && number == 0
}

func (e *Engine) preflightDNSListenerLocked(settings CoreSettings, ports PortSettings) error {
	address := effectiveDNSListen(settings)
	if dnsListenDisabled(address) {
		return nil
	}
	if err := validateDNSListen(address); err != nil {
		return err
	}
	_, port, _ := net.SplitHostPort(address)
	for _, binding := range ports.bindings() {
		if binding.port > 0 && strconv.Itoa(binding.port) == port {
			return failure("INVALID_PORT", "DNS 与本地代理不能使用同一非零端口", false)
		}
	}
	if e.dnsListener != nil && e.dnsListener.address == address {
		return nil
	}
	if e.dnsListener != nil {
		_, ownedPort, _ := net.SplitHostPort(e.dnsListener.address)
		if ownedPort == port {
			return nil
		} // 同端口换绑定地址，不能在停旧前抢占自己的监听。
	}
	tcp, err := net.Listen("tcp", address)
	if err != nil {
		return e.listenerFailure("PORT_IN_USE", "DNS TCP 地址 "+address, err)
	}
	defer tcp.Close()
	udp, err := net.ListenPacket("udp", address)
	if err != nil {
		return e.listenerFailure("PORT_IN_USE", "DNS UDP 地址 "+address, err)
	}
	return udp.Close()
}

type ownedDNSHandler struct {
	listener *ownedDNSListener
	udp      bool
}

func (h ownedDNSHandler) ServeDNS(w D.ResponseWriter, request *D.Msg) {
	defer func() {
		if recovered := recover(); recovered != nil {
			answer := new(D.Msg)
			answer.SetRcode(request, D.RcodeServerFailure)
			_ = w.WriteMsg(answer)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	answer, err := h.listener.service.Load().ServeMsg(ctx, request)
	if err != nil || answer == nil {
		answer = new(D.Msg)
		answer.SetRcode(request, D.RcodeServerFailure)
	}
	if h.udp {
		answer.Truncate(resolver.RequestUDPSize(request))
	}
	answer.Compress = true
	_ = w.WriteMsg(answer)
}

func (e *Engine) startDNSListenerLocked(settings CoreSettings) error {
	address := effectiveDNSListen(settings)
	if dnsListenDisabled(address) {
		return nil
	}
	service := resolver.NodexDNS().DefaultService
	if service == nil {
		return failure("DNS_LISTEN_FAILED", "Mihomo DNS 服务未就绪", true)
	}
	tcp, err := net.Listen("tcp", address)
	if err != nil {
		return e.listenerFailure("DNS_LISTEN_FAILED", "DNS TCP 地址 "+address, err)
	}
	udp, err := net.ListenPacket("udp", address)
	if err != nil {
		_ = tcp.Close()
		return e.listenerFailure("DNS_LISTEN_FAILED", "DNS UDP 地址 "+address, err)
	}
	listener := &ownedDNSListener{address: address, tcp: tcp, udp: udp}
	listener.service.Store(&dnsListenerService{Service: service})
	listener.tcpServer = &D.Server{Listener: tcp, Handler: ownedDNSHandler{listener: listener}}
	listener.udpServer = &D.Server{PacketConn: udp, Handler: ownedDNSHandler{listener: listener, udp: true}}
	e.dnsListener = listener
	go func() { _ = listener.tcpServer.ActivateAndServe() }()
	go func() { _ = listener.udpServer.ActivateAndServe() }()
	return nil
}

func (e *Engine) stopDNSListenerLocked() {
	listener := e.dnsListener
	e.dnsListener = nil
	if listener == nil {
		return
	}
	// 先关闭自持 socket，停止接收新请求；正在处理的查询有自己的有限超时。
	_ = listener.tcp.Close()
	_ = listener.udp.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = listener.tcpServer.ShutdownContext(ctx)
	_ = listener.udpServer.ShutdownContext(ctx)
}
