package coreadapter

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"os"
	"strconv"

	"github.com/metacubex/mihomo/listener/mixed"
	"github.com/metacubex/mihomo/listener/socks"
	"github.com/metacubex/mihomo/tunnel"
)

// 根据系统错误码生成弹窗文案；保留原始监听错误到脱敏日志以便排查。
func (e *Engine) listenerFailure(code, label string, cause error) *APIError {
	e.appendLog("error", fmt.Sprintf("%s监听失败：%v", label, cause))
	var message string
	switch {
	case errors.Is(cause, listenAddrInUse):
		code = "PORT_IN_USE"
		message = label + " 已被占用，请更换端口或关闭占用它的程序。"
	case errors.Is(cause, listenAccessDenied), errors.Is(cause, os.ErrPermission):
		message = "系统拒绝监听" + label + "，请检查端口权限或更换端口。"
	case errors.Is(cause, listenAddrNotAvail):
		message = "无法监听" + label + "，请检查监听地址是否属于本机。"
	default:
		message = "无法监听" + label + "，请检查监听设置后重试。"
	}
	return failure(code, message, true)
}

func chooseListenPort(host string, desired int, automatic bool) (int, error) {
	port, err := probeListenPort(host, desired)
	if err == nil || (!automatic && desired != 0) {
		return port, err
	}
	if desired != 0 {
		// 优先试系统分配的临时端口，兼容自定义临时端口范围。
		port, err = probeListenPort(host, 0)
		if err == nil {
			return port, nil
		}
	}
	// TCP 和 UDP 的保留端口范围可能不同，系统临时端口可能连续落入另一协议
	// 的保留区。对整个 IANA 动态端口范围取样，探测时同时持有两种 socket。
	const dynamicStart, dynamicCount = 49152, 16384
	for range 32 {
		port, err = probeListenPort(host, dynamicStart+rand.IntN(dynamicCount))
		if err == nil {
			return port, nil
		}
	}
	return 0, fmt.Errorf("没有找到同时可用的 TCP/UDP 监听端口：%w", err)
}

func probeListenPort(host string, requested int) (int, error) {
	tcp, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(requested)))
	if err != nil {
		return 0, err
	}
	defer tcp.Close()
	port := tcp.Addr().(*net.TCPAddr).Port
	udp, err := net.ListenPacket("udp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return 0, err
	}
	_ = udp.Close()
	return port, nil
}

// 以 TCP 和 UDP 监听的绑定结果为准，GetPorts 返回非零端口不代表绑定成功。
func (e *Engine) startMixedLocked() error {
	host := e.listenerHostLocked()
	address := net.JoinHostPort(host, fmt.Sprint(e.port))
	tcp, err := mixed.New(address, tunnel.Tunnel)
	if err != nil {
		return err
	}
	udp, err := socks.NewUDP(address, tunnel.Tunnel)
	if err != nil {
		_ = tcp.Close()
		return err
	}
	e.mixedTCP = tcp
	e.mixedUDP = udp
	return nil
}

func (e *Engine) stopMixedLocked() {
	for _, ln := range e.localListeners {
		_ = ln.Close()
	}
	e.localListeners = nil
	if e.mixedUDP != nil {
		_ = e.mixedUDP.Close()
		e.mixedUDP = nil
	}
	if e.mixedTCP != nil {
		_ = e.mixedTCP.Close()
		e.mixedTCP = nil
	}
}
