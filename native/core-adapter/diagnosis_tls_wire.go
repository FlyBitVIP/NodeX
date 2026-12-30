package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/dialer"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/tls"
	"go.yaml.in/yaml/v3"
)

// 对单连接且配置可完整还原的静态节点，沿用正式实例的拨号选项与原始节点配置。
// 观察器只包住本次连接的 socket。提供者、链式代理、复用和特种传输继续使用活动实例。
func instrumentDiagnosisProxy(proxy C.Proxy, config []byte, emit func(DiagnosisStep)) (C.Proxy, func()) {
	unchanged := func() {}
	if emit == nil || len(config) == 0 {
		return proxy, unchanged
	}
	switch proxy.Type() {
	case C.Vless, C.Vmess, C.Trojan, C.Http, C.Socks5:
	default:
		return proxy, unchanged
	}
	info := proxy.ProxyInfo()
	opts, ok := proxy.Adapter().(interface{ DialOptions() []dialer.Option })
	if !ok || info.DialerProxy != "" || info.ProviderName != "" || info.SMUX {
		return proxy, unchanged
	}
	var configNodes struct {
		Proxies []map[string]any `yaml:"proxies"`
	}
	if yaml.Unmarshal(config, &configNodes) != nil {
		return proxy, unchanged
	}
	for _, node := range configNodes.Proxies {
		m, err := canonicalPreviewMapping(node)
		if err != nil || m["name"] != proxy.Name() {
			continue
		}
		if !supportsDiagnosticWire(m) {
			return proxy, unchanged
		}
		if proxy.Type() != C.Trojan && proxy.Type() != C.Http && proxy.Type() != C.Socks5 && m["tls"] != true {
			return proxy, unchanged
		}
		d, finish := wrapDiagnosisDialer(node, dialer.NewDialer(opts.DialOptions()...), emit)
		probe, err := adapter.ParseProxy(node, adapter.WithDialerForAPI(d))
		if err != nil {
			return proxy, unchanged
		}
		if probe.Type() != proxy.Type() || probe.Addr() != proxy.Addr() || probe.Name() != proxy.Name() {
			_ = probe.Close()
			return proxy, unchanged
		}
		return &tlsDiagnosticProxy{Proxy: probe, finish: finish}, func() { _ = probe.Close() }
	}
	return proxy, unchanged
}

func supportsDiagnosticWire(node map[string]any) bool {
	network, _ := node["network"].(string)
	switch network {
	case "", "tcp", "ws", "http", "h2":
	default:
		return false
	}
	// 仅观察标准 TLS/uTLS/REALITY；这些外层协议可能在首段先发送其他消息。
	for _, key := range []string{"dialer-proxy", "flow", "certificate", "private-key", "ech-opts", "shadow-tls-opts", "restls-opts", "jls-opts", "tlsmirror-opts", "encryption", "grpc-opts", "xhttp-opts", "mekya-opts", "mkcp-opts"} {
		if nonemptyPreviewValue(node[key]) {
			return false
		}
	}
	return true
}

type tlsDiagnosticProxy struct {
	C.Proxy
	finish func(error)
}

func (p *tlsDiagnosticProxy) DialContext(ctx context.Context, metadata *C.Metadata) (C.Conn, error) {
	conn, err := p.Proxy.DialContext(ctx, metadata)
	p.finish(err)
	return conn, err
}

// 在线和离线诊断共用报文观测逻辑，分别使用各自的 DNS、路由和拨号器。
func wrapDiagnosisDialer(node map[string]any, d C.Dialer, emit func(DiagnosisStep)) (C.Dialer, func(error)) {
	m, err := canonicalPreviewMapping(node)
	// Vision 等流控可能直接切换到底层 TCP 文件描述符；保留原始 socket，不替换其能力集。
	if err == nil && emit != nil && !nonemptyPreviewValue(m["flow"]) {
		if m["tls"] != true && (m["type"] == "http" || m["type"] == "socks5") {
			wire := &plainHandshakeWire{emit: emit, http: m["type"] == "http"}
			return &tlsDiagnosticDialer{Dialer: d, wire: wire}, wire.finish
		}
		switch m["type"] {
		case "trojan", "vless", "vmess", "http", "socks5", "anytls":
			if m["tls"] == true || m["type"] == "trojan" || m["type"] == "anytls" {
				observer := &tlsDiagnosticDialer{Dialer: d, tlsEmit: emit, anyTLS: m["type"] == "anytls"}
				return observer, observer.finishTLS
			}
		}
	}
	return d, func(error) {}
}

type tlsDiagnosticDialer struct {
	C.Dialer
	wire    diagnosisWireObserver
	tlsEmit protocolEmitter
	anyTLS  bool
	mu      sync.Mutex
	lastTLS *diagnosisTLSWire
}

type diagnosisWireObserver interface {
	inspect(outbound bool, data []byte)
}

func (d *tlsDiagnosticDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	if d.tlsEmit != nil {
		d.mu.Lock()
		d.lastTLS = nil
		d.mu.Unlock()
	}
	c, err := d.Dialer.DialContext(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	if trace, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace); trace != nil {
		trace.confirmStream(c)
	}
	wire := d.wire
	if d.tlsEmit != nil {
		// 各地址重试可以新建 TCP 流，避免下一条连接继续使用上一条流的握手状态。
		tlsWire := &diagnosisTLSWire{emit: d.tlsEmit, address: observedConnectionPeer(c.RemoteAddr()), anyTLS: d.anyTLS}
		if round, _ := ctx.Value(nodeRetryKey{}).(*nodeDialRound); round != nil {
			// 每次地址重试都在该轮结束时上报，避免把前一入口的错误归给最后的连接。
			round.mu.Lock()
			round.tlsWire = tlsWire
			round.mu.Unlock()
		} else {
			d.mu.Lock()
			d.lastTLS = tlsWire
			d.mu.Unlock()
		}
		wire = tlsWire
	}
	return &tlsDiagnosticSocket{Conn: c, wire: wire}, nil
}

func (d *tlsDiagnosticDialer) finishTLS(err error) {
	d.mu.Lock()
	wire := d.lastTLS
	d.lastTLS = nil
	d.mu.Unlock()
	wire.finish(err)
}

func (w *diagnosisTLSWire) finish(err error) {
	if w == nil {
		return
	}
	if err != nil {
		w.dialFailure(err)
	} else if w.anyTLS {
		w.anyTLSComplete()
	}
}

type tlsDiagnosticSocket struct {
	net.Conn
	wire diagnosisWireObserver
}

func (s *tlsDiagnosticSocket) Write(buf []byte) (int, error) {
	n, err := s.Conn.Write(buf)
	s.wire.inspect(true, buf[:n])
	return n, err
}

func (s *tlsDiagnosticSocket) Read(buf []byte) (int, error) {
	n, err := s.Conn.Read(buf)
	s.wire.inspect(false, buf[:n])
	if wire, ok := s.wire.(*diagnosisTLSWire); ok && err != nil {
		wire.readClosed(err)
	}
	return n, err
}

type diagnosisTLSWire struct {
	mu               sync.Mutex
	emit             protocolEmitter
	address          string
	anyTLS           bool
	client           diagnosticTLSRecords
	server           diagnosticTLSRecords
	start            time.Time
	serverBytes      int
	serverHello      bool
	clientALPNAbsent bool
	serverALPNKnown  bool
	serverALPN       string
	alert            bool
	fatalAlert       bool
	closed           bool
}

func (w *diagnosisTLSWire) inspect(outbound bool, data []byte) {
	if len(data) == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if outbound {
		if !w.client.hello.done {
			w.client.read(data, 1, w.sentClientHello, nil)
		}
		return
	}
	w.serverBytes += len(data)
	w.server.read(data, 2, w.receivedServerHello, w.receivedAlert)
}

func (w *diagnosisTLSWire) sentClientHello(body []byte) {
	w.start = time.Now()
	message := "已向节点发送 TLS ClientHello，等待服务端握手响应"
	if sni, alpn, ok := diagnosticClientHello(body); ok {
		if sni == "" {
			sni = "未发送"
		}
		if len(alpn) == 0 {
			w.clientALPNAbsent = true
			alpn = []string{"未提供"}
		}
		message += " · SNI " + sni + " · ALPN 提议 " + strings.Join(alpn, "、")
	} else {
		message += " · SNI 和 ALPN 未能从完整报文观测"
	}
	w.timed("running", message)
}

func (w *diagnosisTLSWire) receivedServerHello(body []byte) {
	w.serverHello = true
	message := "已读取节点 ServerHello，服务端已开始 TLS 协商"
	if version, cipher, alpn, ok := diagnosticServerHello(body); ok {
		message += fmt.Sprintf(" · %s · %s", tls.VersionName(version), tls.CipherSuiteName(cipher))
		if version >= tls.VersionTLS13 {
			message += " · ALPN 协商结果位于加密握手参数中"
		} else {
			w.serverALPN, w.serverALPNKnown = alpn, true
			message += " · ALPN " + negotiatedALPN(alpn)
		}
	}
	w.timed("running", message)
}

func (w *diagnosisTLSWire) anyTLSComplete() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.serverHello || w.start.IsZero() {
		return
	}
	// 官方 AnyTLS 建立新会话时，会先完成 TLS 握手并写入加密身份头，再返回子流。
	// 子流没有协商状态接口，TLS 1.3 且确实发送过 ALPN 时无法从密文取得最终选择。
	message := "节点 TLS 握手已完成"
	switch {
	case w.serverALPNKnown:
		message += " · 协商 ALPN " + negotiatedALPN(w.serverALPN)
	case w.clientALPNAbsent:
		message += " · 协商 ALPN 未协商"
	default:
		message += " · AnyTLS 子流未公开 ALPN 协商结果"
	}
	w.timed("ok", message)
}

func (w *diagnosisTLSWire) receivedAlert(data []byte) {
	if w.alert {
		return
	}
	w.alert = true
	if len(data) < 2 {
		w.timed("info", "读取到节点的 TLS Alert 记录，告警内容无法观测")
		return
	}
	if data[1] == 0 {
		w.timed("info", "节点发送 TLS close_notify，通知关闭 TLS 流")
		return
	}
	w.fatalAlert = data[0] == 2
	w.timed("error", fmt.Sprintf("节点返回 TLS Alert，级别 %d，告警代码 %d", data[0], data[1]))
}

func (w *diagnosisTLSWire) readClosed(err error) {
	var message string
	switch {
	case errors.Is(err, io.EOF):
		message = "入口 TCP 流读取到 EOF，连接已关闭"
	case errors.Is(err, syscall.ECONNRESET), runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(10054)):
		message = "入口套接字报告 TCP 连接被重置"
	default:
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.start.IsZero() {
		return
	}
	w.closed = true
	w.timed("info", message)
}

// 调用方已持有锁。耗时表示从 ClientHello 发出到该次观察的时间。
// 普通 TCP 字节流不携带收到的 IP 首部，也无法取得触发 EOF/重置的报文 TTL。
func (w *diagnosisTLSWire) timed(status, message string) {
	now := time.Now()
	event := DiagnosisEvent{At: now.UTC().Format(time.RFC3339Nano), Status: status, Message: message,
		Address: w.address, PacketTTLUnavailable: true}
	if !w.start.IsZero() {
		ms := now.Sub(w.start).Milliseconds()
		event.DelayMS = &ms
	}
	address := w.address
	w.emit(DiagnosisStep{ID: "node_tls", Status: status, Message: message, HandshakeAddress: &address, Events: []DiagnosisEvent{event}})
}

func (w *diagnosisTLSWire) dialFailure(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.client.hello.discard()
	w.server.hello.discard()
	if w.start.IsZero() || w.fatalAlert {
		return
	}
	if w.serverBytes == 0 {
		w.timed("error", "已发送 ClientHello，未收到节点返回的 TLS 数据："+redactLog(err.Error()))
	} else if msg := strings.ToLower(err.Error()); strings.Contains(msg, "tls:") || strings.Contains(msg, "x509:") {
		w.timed("error", "节点 TLS 握手失败："+redactLog(err.Error()))
	} else if w.serverHello {
		if w.serverBytes <= w.server.hello.recordBytes {
			w.timed("error", "已收到节点 ServerHello，未收到完成 TLS 握手所需的后续记录："+handshakeText(redactLog(err.Error())))
		} else {
			w.timed("info", "最后观测到节点 ServerHello，适配器返回前未取得 TLS 完成状态")
		}
	}
}
