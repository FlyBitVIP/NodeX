package coreadapter

import (
	"context"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"
	"unicode"

	mitls "github.com/metacubex/mihomo/component/tls"
	C "github.com/metacubex/mihomo/constant"
	anysession "github.com/metacubex/mihomo/transport/anytls/session"
	"github.com/metacubex/mihomo/transport/vless"
	"github.com/metacubex/quic-go"
	"github.com/metacubex/tls"
)

type protocolEmitter func(DiagnosisStep)

func (emit protocolEmitter) event(id, status, message string) {
	if emit == nil {
		return
	}
	emit(DiagnosisStep{ID: id, Status: status, Message: message, Events: []DiagnosisEvent{{
		At: time.Now().UTC().Format(time.RFC3339Nano), Status: status, Message: message, PacketTTLUnavailable: id == "node_tls",
	}}})
}

// 证书和 ALPN 是对端提供的字符串；限制长度并去掉控制字符，只读取公开的握手元数据。
func handshakeText(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
	r := []rune(s)
	if len(r) > 192 {
		return string(r[:192]) + "…"
	}
	return s
}

type protocolLayers struct {
	tls        tls.ConnectionState
	vless      bool
	anyStream  bool
	quicStream interface{ StreamID() quic.StreamID }
}

func inspectProtocolLayers(conn net.Conn) (layers protocolLayers) {
	// Mihomo 的 TLS 和 uTLS 共用 GetTLSConnectionState。遍历到下一层出站时停止，
	// 避免读取其他节点的 TLS 参数。深度限制用于防止循环包装。
	if scoped, ok := conn.(interface{ diagnosisProtocolConn() net.Conn }); ok {
		conn = scoped.diagnosisProtocolConn()
	}
	var layer any = conn
	for depth := 0; depth < 32 && layer != nil; depth++ {
		if depth > 0 {
			if _, anotherProxy := layer.(C.Conn); anotherProxy {
				break
			}
		}
		if c, ok := layer.(net.Conn); ok {
			if state := mitls.GetTLSConnectionState(c); state.HandshakeComplete {
				layers.tls = state
				break
			}
		}
		switch s := layer.(type) {
		case *vless.Conn:
			layers.vless = true
		case *anysession.Stream:
			layers.anyStream = true
		case interface{ StreamID() quic.StreamID }:
			layers.quicStream = s
		}
		switch c := layer.(type) {
		case interface{ Upstream() any }:
			layer = c.Upstream()
		case interface{ NetConn() net.Conn }:
			layer = c.NetConn()
		default:
			return layers
		}
	}
	return layers
}

func emitNegotiatedTLS(emit protocolEmitter, state tls.ConnectionState) {
	emit.event("node_tls", "ok", fmt.Sprintf("协商版本 %s，密码套件 %s", tls.VersionName(state.Version), tls.CipherSuiteName(state.CipherSuite)))
	sni := handshakeText(state.ServerName)
	if sni == "" {
		sni = "未发送"
	}
	emit.event("node_tls", "ok", "SNI "+sni)
	reuse := "完整握手"
	if state.DidResume {
		reuse = "TLS 会话恢复"
	}
	emit.event("node_tls", "ok", fmt.Sprintf("协商 ALPN %s，%s", negotiatedALPN(state.NegotiatedProtocol), reuse))
	if len(state.PeerCertificates) != 0 {
		leaf := state.PeerCertificates[0]
		emit.event("node_tls", "ok", fmt.Sprintf("对端提供 %d 张证书；叶证书 %s；签发者 %s；有效期 %s 至 %s（UTC）",
			len(state.PeerCertificates), handshakeText(leaf.Subject.CommonName), handshakeText(leaf.Issuer.CommonName),
			leaf.NotBefore.UTC().Format(time.DateOnly), leaf.NotAfter.UTC().Format(time.DateOnly)))
	}
}

func negotiatedALPN(protocol string) string {
	if protocol == "" {
		return "未协商"
	}
	return handshakeText(protocol)
}

type protocolProbeConn struct {
	net.Conn
	kind      C.AdapterType
	emit      protocolEmitter
	readOnce  sync.Once
	writeOnce sync.Once
	phaseMu   sync.Mutex
	readSeen  bool
	vless     bool
}

// 包装经指定节点建立的测试流，向 HTTP/TLS 层原样返回首次读写结果。
// VLESS、VMess 和 HY2 在首次 Read 返回有效载荷之前已经解析了各自的服务端响应头。
func observeNodeProtocolConn(ctx context.Context, kind C.AdapterType, conn net.Conn, emit func(DiagnosisStep)) net.Conn {
	if emit == nil {
		return conn
	}
	report := protocolEmitter(emit)
	layers := inspectProtocolLayers(conn)
	if layers.tls.HandshakeComplete {
		emitNegotiatedTLS(report, layers.tls)
	}
	switch {
	case layers.quicStream != nil:
		report.event("protocol", "running", fmt.Sprintf("QUIC 双向流 #%d 已打开；底层会话采用 TLS 1.3，流接口未返回会话的 ALPN 或密码套件", layers.quicStream.StreamID()))
	case layers.anyStream:
		message := "已打开 AnyTLS 会话子流并写入目标地址；该流未公开会话复用标记或 TLS 参数"
		if trace, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace); trace != nil {
			peer := observedConnectionPeer(conn.RemoteAddr())
			trace.mu.Lock()
			for _, a := range trace.attempts {
				if a.success && a.address.String() == peer {
					message = "已在本次新建立的 TCP 连接上打开 AnyTLS 会话子流，并写入目标地址"
					break
				}
			}
			trace.mu.Unlock()
		}
		report.event("protocol", "ok", message)
	}
	switch kind {
	case C.Http:
		report.event("protocol", "ok", "HTTP 代理已返回 CONNECT 200，隧道建立")
		return conn
	case C.Socks5:
		// 官方适配器返回流本身不保证 CONNECT REP 为零，保留原始报文记录的应答码。
		report.event("protocol", "info", "SOCKS5 适配器已返回节点流")
		return conn
	case C.Hysteria2:
		report.event("authentication", "ok", "Mihomo 已在通过 HTTP/3 鉴权的 QUIC 会话上打开流（可复用已有会话）")
	case C.Vless, C.Vmess, C.AnyTLS, C.Trojan, C.Tuic, C.Shadowsocks, C.ShadowsocksR:
	default:
		return conn
	}
	return &protocolProbeConn{Conn: conn, kind: kind, emit: report, vless: layers.vless}
}

func (c *protocolProbeConn) Write(b []byte) (int, error) {
	n, err := c.Conn.Write(b)
	if n > 0 {
		c.writeOnce.Do(func() {
			// 双向流允许读写并行；返回数据已经上报后，迟到的首写回调不能将状态退回“进行中”。
			c.phaseMu.Lock()
			defer c.phaseMu.Unlock()
			if c.readSeen {
				return
			}
			if c.vless {
				c.emit.event("protocol", "running", fmt.Sprintf("VLESS 已发送节点请求头（协议版本 0、目标地址）与首批 %d 字节负载", n))
			} else {
				c.emit.event("protocol", "running", fmt.Sprintf("%s 节点流首次写入 %d 字节", c.kind.String(), n))
			}
		})
	}
	return n, err
}

func (c *protocolProbeConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if n > 0 || err != nil {
		c.readOnce.Do(func() {
			c.phaseMu.Lock()
			defer c.phaseMu.Unlock()
			c.readSeen = true
			if n == 0 {
				// EOF 既可能来自目标，也可能来自中间链路。没有协议拒绝证据时只记观察结果。
				c.emit.event("protocol", "info", c.kind.String()+" 节点流在首个有效载荷前返回："+handshakeText(redactLog(err.Error())))
				return
			}
			if c.vless {
				c.emit.event("authentication", "ok", "Mihomo 已校验 VLESS 响应版本 0 并从该节点流读到有效载荷，服务端已接受本次请求")
			}
			switch c.kind {
			case C.Vless, C.Vmess:
				c.emit.event("protocol", "ok", c.kind.String()+" 节点流已返回有效载荷，协议响应已通过内核解析")
			case C.Hysteria2:
				c.emit.event("protocol", "ok", "Hysteria2 已返回成功的 TCP 转发响应及有效载荷")
			default:
				c.emit.event("protocol", "ok", fmt.Sprintf("%s 节点流首次收到 %d 字节", c.kind.String(), n))
			}
		})
	}
	return n, err
}
