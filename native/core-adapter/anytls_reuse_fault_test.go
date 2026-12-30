package coreadapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
	M "github.com/metacubex/sing/common/metadata"
)

// 只丢弃指定物理连接的回程，不发 FIN/RST。客户端仍能写入，服务端仍能
// 统计目标请求数。新连接不受影响，可据此检测恢复时的重复请求。
type anyTLSFaultWire struct {
	net.Conn
	peer   *anyTLSFaultPeer
	silent atomic.Bool
}

func (w *anyTLSFaultWire) Write(data []byte) (int, error) {
	if w.silent.Load() {
		return len(data), nil
	}
	// 在 TLS 加密前观察 AnyTLS v2 的 HeartResponse 帧，保留请求编号。
	// 只对指定场景丢弃首个响应，后续仍由真实会话响应。
	if len(data) == 7 && data[0] == 9 {
		id := binary.BigEndian.Uint32(data[1:5])
		switch w.peer.heartbeats.Add(1) {
		case 1:
			w.peer.firstID.Store(id)
			if w.peer.dropFirst.Load() {
				return len(data), nil
			}
		case 2:
			w.peer.secondID.Store(id)
		}
	}
	return w.Conn.Write(data)
}

type anyTLSFaultPeer struct {
	proxy      C.Proxy
	physical   atomic.Int32
	requests   atomic.Int32
	pending    chan struct{}
	dropFirst  atomic.Bool
	heartbeats atomic.Int32
	firstID    atomic.Uint32
	secondID   atomic.Uint32
}

func newAnyTLSFaultPeer(t *testing.T) *anyTLSFaultPeer {
	t.Helper()
	seed := httptest.NewTLSServer(http.NotFoundHandler())
	cert := seed.TLS.Certificates[0]
	seed.Close()
	pin := sha256.Sum256(cert.Certificate[0])
	listener, err := tls.Listen("tcp4", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	proxy, err := adapter.ParseProxy(map[string]any{
		"name": "single", "type": "anytls", "password": "fixture-password",
		"server": "127.0.0.1", "port": listener.Addr().(*net.TCPAddr).Port,
		"sni": "example.com", "fingerprint": hex.EncodeToString(pin[:]),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	peer := &anyTLSFaultPeer{proxy: proxy, pending: make(chan struct{}, 1)}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go peer.serve(&anyTLSFaultWire{Conn: conn, peer: peer}, peer.physical.Add(1))
		}
	}()
	return peer
}

func (p *anyTLSFaultPeer) serve(wire *anyTLSFaultWire, physical int32) {
	defer wire.Close()
	_ = wire.SetDeadline(time.Now().Add(20 * time.Second))
	var header [34]byte
	digest := sha256.Sum256([]byte("fixture-password"))
	if _, err := io.ReadFull(wire, header[:]); err != nil || !bytes.Equal(header[:32], digest[:]) {
		return
	}
	if _, err := io.CopyN(io.Discard, wire, int64(binary.BigEndian.Uint16(header[32:]))); err != nil {
		return
	}
	var factory atomic.Pointer[padding.PaddingFactory]
	padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
	server := session.NewServerSession(wire, func(stream *session.Stream) {
		defer stream.Close()
		target, err := M.SocksaddrSerializer.ReadAddrPort(stream)
		if err != nil {
			return
		}
		p.requests.Add(1)
		switch target.Fqdn {
		case "refused.invalid":
			_ = stream.HandshakeFailure(errors.New("fixture target refused"))
			return
		case "silent.invalid", "late.invalid", "slow.invalid":
			if physical != 1 {
				return
			}
			// 确认业务字节已到达对端后再触发取消，覆盖不能重放首包的情形。
			var first [1]byte
			if _, err := io.ReadFull(stream, first[:]); err != nil || first[0] != 7 {
				return
			}
			wire.silent.Store(target.Fqdn != "slow.invalid")
			if target.Fqdn == "late.invalid" {
				// 当前是第二条流。仅放行第一条流的旧 SYNACK（命令、流号、空载荷），
				// 其余回包包括心跳响应都丢弃。旧确认不得取消当前流的超时保护。
				if _, err := wire.Conn.Write([]byte{7, 0, 0, 0, 1, 0, 0}); err != nil {
					return
				}
			}
			select {
			case p.pending <- struct{}{}:
			default:
			}
			// 模拟服务端仍在等待目标建连，保持流等待客户端主动取消。
			// slow 场景仅目标响应慢，物理通道仍可正常收发心跳。
			_, _ = io.Copy(io.Discard, stream)
			return
		}
		if stream.HandshakeSuccess() == nil {
			_, _ = io.CopyN(stream, stream, 1)
		}
	}, &factory)
	server.Run()
	_ = server.Close()
}

func (p *anyTLSFaultPeer) open(t *testing.T, target string) net.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 7*time.Second)
	defer cancel()
	metadata, err := metadataForURL("https://" + target)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := p.proxy.DialContext(ctx, metadata)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(7 * time.Second))
	return conn
}

func (p *anyTLSFaultPeer) echo(t *testing.T) {
	t.Helper()
	c := p.open(t, "echo.invalid")
	defer c.Close()
	if _, err := c.Write([]byte{42}); err != nil {
		t.Fatal(err)
	}
	var reply [1]byte
	if _, err := io.ReadFull(c, reply[:]); err != nil || reply[0] != 42 {
		t.Fatalf("真实转发未恢复，物理连接 %d，业务请求 %d，错误 %v", p.physical.Load(), p.requests.Load(), err)
	}
}

// 服务端收到业务请求后，上一个流才进入可复用状态。
func (p *anyTLSFaultPeer) unconfirmed(t *testing.T, target string) net.Conn {
	t.Helper()
	c := p.open(t, target)
	if _, err := c.Write([]byte{7}); err != nil {
		c.Close()
		t.Fatal(err)
	}
	select {
	case <-p.pending:
	case <-time.After(2 * time.Second):
		c.Close()
		t.Fatal("未确认流没有复用首条健康连接")
	}
	return c
}

func TestAnyTLSReuseSilentReturnPath(t *testing.T) {
	for _, target := range []string{"silent.invalid", "late.invalid"} {
		t.Run(target, func(t *testing.T) {
			t.Parallel()
			p := newAnyTLSFaultPeer(t)
			p.echo(t)
			c := p.unconfirmed(t, target)
			defer c.Close()
			if target == "late.invalid" {
				// 内核也可能返回超时错误，测试按应用设置的截止时间判断请求是否及时结束。
				deadline := time.Now().Add(7 * time.Second)
				if err := c.SetReadDeadline(deadline); err != nil {
					t.Fatal(err)
				}
				var reply [1]byte
				if _, err := c.Read(reply[:]); err == nil || !time.Now().Before(deadline) {
					t.Fatalf("迟到确认干扰了新流超时，直至应用读截止仍未关闭，错误 %v", err)
				}
			}
			// silent 场景在确认前取消请求，后续请求应避开失联会话。
			_ = c.Close()
			p.echo(t)
			p.echo(t)
			if p.physical.Load() != 2 || p.requests.Load() != 4 {
				t.Fatalf("异常会话被重复使用、发生重放或恢复后未复用，物理连接 %d，业务请求 %d", p.physical.Load(), p.requests.Load())
			}
		})
	}
}

func TestAnyTLSReuseCanceledStreamOnHealthyLink(t *testing.T) {
	for _, scenario := range []string{"slow-target", "lost-first-heartbeat"} {
		t.Run(scenario, func(t *testing.T) {
			t.Parallel()
			p := newAnyTLSFaultPeer(t)
			p.dropFirst.Store(scenario == "lost-first-heartbeat")
			p.echo(t)
			const rounds = 8
			for range rounds {
				_ = p.unconfirmed(t, "slow.invalid").Close()
				p.echo(t)
			}
			if p.physical.Load() != 1 || p.requests.Load() != 1+2*rounds {
				t.Fatalf("取消慢目标请求影响健康会话，物理连接 %d，业务请求 %d", p.physical.Load(), p.requests.Load())
			}
			if p.heartbeats.Load() == 0 {
				t.Fatal("未确认流关闭后，没有验证底层连接就复用了会话")
			}
			if p.dropFirst.Load() && (p.heartbeats.Load() < 2 || p.firstID.Load() != p.secondID.Load()) {
				t.Fatalf("首个心跳响应丢失时未按原编号重试，响应次数 %d，编号 %d / %d", p.heartbeats.Load(), p.firstID.Load(), p.secondID.Load())
			}
		})
	}
}

// 目标拒绝由服务端明确返回，说明底层链路可用。连续失败不应重试目标或新建 TLS。
func TestAnyTLSReuseTargetRefusalPreservesSession(t *testing.T) {
	p := newAnyTLSFaultPeer(t)
	p.echo(t)
	const rounds = 24
	for range rounds {
		c := p.open(t, "refused.invalid")
		var reply [1]byte
		_, err := c.Read(reply[:])
		_ = c.Close()
		if err == nil || !strings.Contains(err.Error(), "fixture target refused") {
			t.Fatalf("未收到原始目标拒绝信息，错误 %v", err)
		}
		p.echo(t)
	}
	if p.physical.Load() != 1 || p.requests.Load() != 1+2*rounds {
		t.Fatalf("目标拒绝导致重复请求或频繁重连，物理连接 %d，业务请求 %d", p.physical.Load(), p.requests.Load())
	}
	if p.heartbeats.Load() != 0 {
		t.Fatalf("已确认的拒绝或健康回显额外触发了 %d 次心跳", p.heartbeats.Load())
	}
}
