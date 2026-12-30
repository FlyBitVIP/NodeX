package coreadapter

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/transport/socks5"
	"go.yaml.in/yaml/v3"
)

func proxyFixtureListener(t *testing.T, handle func(net.Conn) error) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		c, err := l.Accept()
		if err == nil {
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(4 * time.Second))
			err = handle(c)
		}
		done <- err
	}()
	t.Cleanup(func() {
		l.Close()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return l
}

// 通过 HTTP 和 SOCKS5 握手检查状态码、认证结果和敏感字段过滤。
func TestNodeDiagnosisPlainProxyWithRealReplies(t *testing.T) {
	const user, pass = "sensitive-user", "sensitive-password"
	for _, tc := range []struct {
		kind     string
		code     int
		badAuth  bool
		offline  bool
		expected string
	}{
		{"http", 200, false, true, "代理接受了本次携带授权头的 CONNECT 请求"},
		{"http", 407, true, false, "HTTP 代理返回 407"},
		{"socks5", 0, false, false, "应答及绑定地址已完整读取"},
		{"socks5", 0, true, true, "SOCKS5 服务端拒绝凭据"},
		{"socks5", 5, false, false, "REP 0x05（连接被拒绝）"},
	} {
		t.Run(fmt.Sprintf("%s_%d_%v", tc.kind, tc.code, tc.badAuth), func(t *testing.T) {
			l := proxyFixtureListener(t, func(c net.Conn) error {
				b := bufio.NewReader(c)
				if tc.kind == "http" {
					request, err := http.ReadRequest(b)
					if err != nil || request.Method != "CONNECT" || request.Header.Get("Proxy-Authorization") == "" {
						return fmt.Errorf("未收到带凭据的 HTTP CONNECT")
					}
					if _, err := fmt.Fprintf(c, "HTTP/1.1 %d Fixture\r\n\r\n", tc.code); err != nil || tc.code != 200 {
						return err
					}
				} else {
					raw := make([]byte, 3)
					if _, err := io.ReadFull(b, raw); err != nil || !bytes.Equal(raw, []byte{5, 1, 2}) {
						return fmt.Errorf("SOCKS5 方法协商错误")
					}
					if _, err := c.Write([]byte{5, 2}); err != nil {
						return err
					}
					auth := make([]byte, 3+len(user)+len(pass))
					if _, err := io.ReadFull(b, auth); err != nil {
						return err
					}
					status := byte(0)
					if tc.badAuth {
						status = 1
					}
					if _, err := c.Write([]byte{1, status}); err != nil || tc.badAuth {
						return err
					}
					if _, err := io.ReadFull(b, raw); err != nil || !bytes.Equal(raw, []byte{5, 1, 0}) {
						return fmt.Errorf("未收到 SOCKS5 CONNECT")
					}
					if _, err := socks5.ReadAddr(b, make([]byte, socks5.MaxAddrLen)); err != nil {
						return err
					}
					if _, err := c.Write([]byte{5, byte(tc.code), 0, 1, 127, 0, 0, 1, 0, 0}); err != nil || tc.code != 0 {
						return err
					}
				}
				if _, err := http.ReadRequest(b); err != nil {
					return err
				}
				_, err := io.WriteString(c, "HTTP/1.1 204 No Content\r\n\r\n")
				return err
			})
			node := map[string]any{"type": tc.kind, "name": "test", "server": "127.0.0.1", "port": l.Addr().(*net.TCPAddr).Port, "username": user, "password": pass}
			cfg, err := yaml.Marshal(map[string]any{"proxies": []any{node}})
			if err != nil {
				t.Fatal(err)
			}
			trace := &tlsTraceFixture{}
			live := &diagnosisRun{forward: trace.emit}
			var result NodeDiagnosis
			if tc.offline {
				result, err = previewEngine(t).previewNodeDiagnosis(nodeDiagnosisOptions{Name: "test", Config: string(cfg), URL: "http://target.invalid/check", Timeout: 2000}, live)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				p, err := adapter.ParseProxy(node)
				if err != nil {
					t.Fatal(err)
				}
				defer p.Close()
				proxy, release := instrumentDiagnosisProxy(p, cfg, live.record)
				defer release()
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				result = diagnoseProxy(ctx, proxy, "http://target.invalid/check", diagnosisDNSOptions{Live: live, Config: cfg})
			}
			log := trace.log()
			serialized := fmt.Sprint(live.value, result)
			for _, secret := range []string{user, pass, base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))} {
				if strings.Contains(log, secret) || strings.Contains(serialized, secret) {
					t.Fatal("诊断泄漏身份信息")
				}
			}
			ok := !tc.badAuth && (tc.code == 0 || tc.code == 200)
			if (result.Status == "success") != ok || !strings.Contains(log, tc.expected) ||
				tc.kind == "socks5" && tc.code == 5 && !live.hasStatus("protocol", "error") {
				t.Fatalf("%+v\n%s", result, log)
			}
		})
	}
}

func TestNodeDiagnosisPlainProxyPendingReplyIsLive(t *testing.T) {
	for _, kind := range []string{"http", "socks5"} {
		t.Run(kind, func(t *testing.T) {
			accepted := make(chan struct{})
			l := proxyFixtureListener(t, func(c net.Conn) error {
				close(accepted)
				io.Copy(io.Discard, c)
				return nil
			})
			node := map[string]any{"type": kind, "name": "stall", "server": "127.0.0.1", "port": l.Addr().(*net.TCPAddr).Port}
			p, err := adapter.ParseProxy(node)
			if err != nil {
				t.Fatal(err)
			}
			defer p.Close()
			cfg, err := yaml.Marshal(map[string]any{"proxies": []any{node}})
			if err != nil {
				t.Fatal(err)
			}
			trace := &tlsTraceFixture{events: make(chan struct{}, 4)}
			probe, release := instrumentDiagnosisProxy(p, cfg, trace.emit)
			defer release()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			done := make(chan error, 1)
			go func() {
				meta, _ := metadataForURL("http://target.invalid/")
				_, e := probe.DialContext(ctx, meta)
				done <- e
			}()
			select {
			case <-trace.events:
				if !strings.Contains(trace.log(), "protocol running") {
					t.Fatal(trace.log())
				}
			case <-ctx.Done():
				t.Fatal("超时前未收到握手进展")
			}
			// TCP 写入完成时服务端的 Accept 可能尚未被调度。等测试服务确认接入后再取消。
			select {
			case <-accepted:
			case <-ctx.Done():
				t.Fatal("测试代理未接受本地连接")
			}
			cancel()
			if err := <-done; err == nil || !strings.Contains(trace.log(), "protocol error") {
				t.Fatalf("等待应答断开时未标识协议阶段：%v %s", err, trace.log())
			}
		})
	}
}

// 使用一个真实 TLS 服务端，转发首条 ServerHello 后扣住其余 TLS 记录。
type holdAfterHello struct {
	net.Conn
	done <-chan struct{}
}

func (c holdAfterHello) Write(p []byte) (int, error) {
	if len(p) < 6 || p[0] != 22 || p[5] != 2 {
		return c.Conn.Write(p)
	}
	n := 5 + int(binary.BigEndian.Uint16(p[3:5]))
	if n > len(p) {
		return 0, fmt.Errorf("测试 TLS 服务端拆分了首条记录")
	}
	written, err := c.Conn.Write(p[:n])
	if err == nil {
		<-c.done
		err = io.ErrClosedPipe
	}
	return written, err
}

func TestNodeDiagnosisVlessTLSOnlyServerHello(t *testing.T) {
	dummy := httptest.NewTLSServer(http.NotFoundHandler())
	cert := dummy.TLS.Certificates[0]
	dummy.Close()
	stop := make(chan struct{})
	l := proxyFixtureListener(t, func(c net.Conn) error {
		server := tls.Server(holdAfterHello{c, stop}, &tls.Config{Certificates: []tls.Certificate{cert}})
		_ = server.Handshake()
		return nil
	})
	defer close(stop)
	trace := &tlsTraceFixture{events: make(chan struct{}, 4)}
	p := newTraceVless(t, l, "", false, trace)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		meta, _ := metadataForURL("http://target.invalid/")
		_, err := p.DialContext(ctx, meta)
		done <- err
	}()
	for !strings.Contains(trace.log(), "已读取节点 ServerHello") {
		select {
		case <-ctx.Done():
			t.Fatal(trace.log())
		case <-trace.events:
		}
	}
	cancel()
	if err := <-done; err == nil || !strings.Contains(trace.log(), "未收到完成 TLS 握手所需的后续记录") {
		t.Fatalf("%v\n%s", err, trace.log())
	}
}

// TLS 已完成，代理未回复 CONNECT。密文等待超时不属于 TLS 握手失败。
func TestNodeDiagnosisTLSProxyStallAfterHandshake(t *testing.T) {
	dummy := httptest.NewTLSServer(http.NotFoundHandler())
	cert := dummy.TLS.Certificates[0]
	dummy.Close()
	gotRequest := make(chan struct{})
	l := proxyFixtureListener(t, func(c net.Conn) error {
		c = tls.Server(c, &tls.Config{Certificates: []tls.Certificate{cert}})
		request, err := http.ReadRequest(bufio.NewReader(c))
		if err != nil || request.Method != "CONNECT" {
			return fmt.Errorf("测试未完成加密的 CONNECT")
		}
		close(gotRequest)
		io.Copy(io.Discard, c)
		return nil
	})
	node := map[string]any{"type": "http", "name": "HTTPS", "server": "127.0.0.1", "port": l.Addr().(*net.TCPAddr).Port, "tls": true, "skip-cert-verify": true}
	p, err := adapter.ParseProxy(node)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	raw, err := yaml.Marshal(map[string]any{"proxies": []any{node}})
	if err != nil {
		t.Fatal(err)
	}
	trace := &tlsTraceFixture{}
	probe, release := instrumentDiagnosisProxy(p, raw, trace.emit)
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		meta, _ := metadataForURL("http://target.invalid/")
		_, err := probe.DialContext(ctx, meta)
		done <- err
	}()
	select {
	case <-gotRequest:
	case <-ctx.Done():
		t.Fatal("没有收到加密的 CONNECT")
	}
	cancel()
	if err := <-done; err == nil || !strings.Contains(trace.log(), "ServerHello") || strings.Contains(trace.log(), "node_tls error") {
		t.Fatalf("%v\n%s", err, trace.log())
	}
}
