package coreadapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	stdtls "crypto/tls"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/anytls/padding"
	anysession "github.com/metacubex/mihomo/transport/anytls/session"
	M "github.com/metacubex/sing/common/metadata"
	"go.yaml.in/yaml/v3"
)

type tlsTraceFixture struct {
	mu     sync.Mutex
	steps  []DiagnosisStep
	events chan struct{}
}

func TestNodeDiagnosisAnyTLSSessionReuse(t *testing.T) {
	seed := httptest.NewTLSServer(http.NotFoundHandler())
	cert := seed.TLS.Certificates[0]
	seed.Close()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	serverDone := make(chan error, 1)
	go func() {
		raw, err := l.Accept()
		if err != nil {
			serverDone <- err
			return
		}
		defer raw.Close()
		_ = raw.SetDeadline(time.Now().Add(5 * time.Second))
		c := stdtls.Server(raw, &stdtls.Config{Certificates: []stdtls.Certificate{cert}})
		header := make([]byte, 34)
		_, err = io.ReadFull(c, header)
		digest := sha256.Sum256([]byte("fixture-password"))
		if err != nil || !bytes.Equal(header[:32], digest[:]) {
			serverDone <- fmt.Errorf("AnyTLS 身份头读取错误")
			return
		}
		if _, err = io.CopyN(io.Discard, c, int64(binary.BigEndian.Uint16(header[32:]))); err != nil {
			serverDone <- err
			return
		}
		var factory atomic.Pointer[padding.PaddingFactory]
		padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
		s := anysession.NewServerSession(c, func(stream *anysession.Stream) {
			if _, e := M.SocksaddrSerializer.ReadAddrPort(stream); e != nil {
				return
			}
			_ = stream.HandshakeSuccess()
			payload := make([]byte, 4)
			if _, e := io.ReadFull(stream, payload); e == nil && string(payload) == "ping" {
				_, _ = stream.Write([]byte("pong"))
			}
		}, &factory)
		s.Run()
		_ = s.Close()
		serverDone <- nil
	}()
	addr := l.Addr().(*net.TCPAddr)
	p, err := adapter.ParseProxy(map[string]any{"name": "A", "type": "anytls", "server": "127.0.0.1", "port": addr.Port, "sni": "example.com", "password": "fixture-password", "skip-cert-verify": true})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	for i := 0; i < 2; i++ {
		log := &tlsTraceFixture{events: make(chan struct{}, 1)}
		work, _ := startDiagnosisDialTrace(ctx, "127.0.0.1", strconv.Itoa(addr.Port), nil, log.emit)
		m, _ := metadataForURL("http://127.0.0.1/test")
		c, err := p.DialContext(work, m)
		if err != nil {
			t.Fatal(err)
		}
		stream := observeNodeProtocolConn(work, p.Type(), c, log.emit)
		if _, err = stream.Write([]byte("ping")); err != nil {
			t.Fatal(err)
		}
		reply := make([]byte, 4)
		if _, err = io.ReadFull(stream, reply); err != nil || string(reply) != "pong" {
			t.Fatalf("AnyTLS 读写失败：%v", err)
		}
		stream.Close()
		output := log.log()
		if !strings.Contains(output, "AnyTLS 会话子流") || strings.Contains(output, "本次新建立") != (i == 0) || strings.Contains(output, "fixture-password") {
			t.Fatalf("第 %d 次诊断：%s", i+1, output)
		}
	}
	_ = p.Close()
	if err := <-serverDone; err != nil {
		t.Fatal(err)
	}
}

func (f *tlsTraceFixture) emit(step DiagnosisStep) {
	f.mu.Lock()
	f.steps = append(f.steps, step)
	f.mu.Unlock()
	select {
	case f.events <- struct{}{}:
	default:
	}
}
func (f *tlsTraceFixture) log() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out strings.Builder
	for _, s := range f.steps {
		fmt.Fprintf(&out, "%s %s %s\n", s.ID, s.Status, s.Message)
	}
	return out.String()
}

func TestDiagnosisRPCReportsFreshAnyTLSHello(t *testing.T) {
	pin, port, accepted := diagnosisAnyTLSFixture(t)
	config := fmt.Sprintf("proxies: [{name: AnyTLS, type: anytls, server: 127.0.0.1, port: %d, password: fixture-password, sni: example.com, alpn: [h2, http/1.1], fingerprint: '%s'}]\nrules: ['MATCH,DIRECT']", port, pin)
	engine := featureEngine(t, config)
	for attempt := range 2 {
		id := fmt.Sprintf("fresh-anytls-%d", attempt)
		start := featureCall(t, engine, "core.nodeDiagnosis", map[string]any{"name": "AnyTLS", "url": "http://target.invalid/generate_204", "requestId": id, "timeout": 3000})
		if !start.OK {
			t.Fatal(start.Error)
		}
		final := readProgress(t, engine, id, func(result NodeDiagnosis) bool { return result.Status != "running" })
		if final.Status != "success" {
			t.Fatal(final.Error)
		}
		index := slices.IndexFunc(final.Steps, func(step DiagnosisStep) bool { return step.ID == "node_tls" })
		if index < 0 || final.Steps[index].Status != "ok" || !slices.ContainsFunc(final.Steps[index].Events, func(event DiagnosisEvent) bool {
			return strings.Contains(event.Message, "ClientHello") && strings.Contains(event.Message, "SNI example.com · ALPN 提议 h2、http/1.1") && event.PacketTTLUnavailable
		}) {
			t.Fatalf("运行内核的 AnyTLS 独立新会话没有上报实际 SNI、ALPN 和 TTL 状态：%+v", final)
		}
	}
	if accepted.Load() != 2 {
		t.Fatalf("两次在线诊断应各建立一条 AnyTLS 入口连接，实际 %d 条", accepted.Load())
	}
}

// 使用同一个官方 VLESS client 与真实本地 TLS 服务端，测到的是本次协议连接，
// 同时确保订阅中的 UUID 不会通过报文观测或证书展示进入诊断输出。
func TestNodeDiagnosisVlessTLSRoundTrip(t *testing.T) {
	seed := httptest.NewTLSServer(http.NotFoundHandler())
	cert := seed.TLS.Certificates[0]
	seed.Close()
	for _, tc := range []struct {
		name, fingerprint string
		verify            bool
		maxVersion        uint16
	}{
		{name: "TLS"}, {name: "uTLS", fingerprint: "chrome"}, {name: "证书失败", verify: true},
		{name: "TLS1.2 明文 ALPN", maxVersion: stdtls.VersionTLS12},
	} {
		t.Run(tc.name, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			serverDone := make(chan error, 1)
			go func() {
				raw, err := listener.Accept()
				if err != nil {
					serverDone <- err
					return
				}
				defer raw.Close()
				_ = raw.SetDeadline(time.Now().Add(3 * time.Second))
				c := stdtls.Server(raw, &stdtls.Config{Certificates: []stdtls.Certificate{cert}, NextProtos: []string{"http/1.1"}, MaxVersion: tc.maxVersion})
				if err = c.Handshake(); err != nil {
					serverDone <- err
					return
				}
				// VLESS TCP 请求头与负载会合并在首次 Write 中发送。测试目标使用固定 IPv4。
				packet := make([]byte, 1+16+1+1+2+1+4+4)
				if _, err = io.ReadFull(c, packet); err == nil && (packet[0] != 0 || !bytes.Equal(packet[len(packet)-4:], []byte("ping"))) {
					err = fmt.Errorf("invalid VLESS request")
				}
				if err == nil {
					_, err = c.Write([]byte{0, 0, 'p', 'o', 'n', 'g'})
				}
				serverDone <- err
			}()
			f := &tlsTraceFixture{events: make(chan struct{}, 1)}
			p := newTraceVless(t, listener, tc.fingerprint, tc.verify, f)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			meta, _ := metadataForURL("http://127.0.0.1/test")
			conn, err := p.DialContext(ctx, meta)
			if tc.verify {
				if err == nil {
					conn.Close()
					t.Fatal("untrusted certificate accepted")
				}
				if !strings.Contains(f.log(), "node_tls error") || !strings.Contains(f.log(), "ClientHello") ||
					!strings.Contains(f.log(), "SNI example.com · ALPN 提议 http/1.1") {
					t.Fatal(f.log())
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				stream := observeNodeProtocolConn(ctx, C.Vless, conn, f.emit)
				defer stream.Close()
				if _, err = stream.Write([]byte("ping")); err != nil {
					t.Fatal(err)
				}
				reply := make([]byte, 4)
				if _, err = io.ReadFull(stream, reply); err != nil || string(reply) != "pong" {
					t.Fatalf("node stream: %q %v", reply, err)
				}
				log := f.log()
				for _, want := range []string{"ClientHello", "ServerHello", "TLS_", "SNI example.com", "叶证书", "有效载荷", "协商 ALPN http/1.1"} {
					if !strings.Contains(log, want) {
						t.Fatalf("未记录 %q:\n%s", want, log)
					}
				}
				if tc.maxVersion == stdtls.VersionTLS12 && !strings.Contains(log, "已读取节点 ServerHello，服务端已开始 TLS 协商 · TLS 1.2 · TLS_") {
					t.Fatalf("ServerHello 没有公布实测 TLS 1.2：\n%s", log)
				}
			}
			if err := <-serverDone; !tc.verify && err != nil {
				t.Fatal(err)
			}
			if strings.Contains(f.log(), "147a32dc") {
				t.Fatal("泄漏了节点 UUID")
			}
		})
	}
}

func TestDiagnosisTLSFragmentedClientHelloAndPeerClose(t *testing.T) {
	client, server := net.Pipe()
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = server.SetDeadline(time.Now().Add(3 * time.Second))
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer client.Close()
		tlsConn := stdtls.Client(client, &stdtls.Config{ServerName: "diagnostic.example", NextProtos: []string{"h2", "http/1.1"}})
		_ = tlsConn.HandshakeContext(ctx)
	}()
	var header [5]byte
	if _, err := io.ReadFull(server, header[:]); err != nil {
		t.Fatal(err)
	}
	hello := make([]byte, binary.BigEndian.Uint16(header[3:]))
	if _, err := io.ReadFull(server, hello); err != nil {
		t.Fatal(err)
	}
	_ = server.Close()
	<-done
	trace := &tlsTraceFixture{}
	wire := diagnosisTLSWire{emit: trace.emit, address: "192.0.2.10:443"}
	for _, chunk := range [][]byte{hello[:2], hello[2:7], hello[7:]} {
		binary.BigEndian.PutUint16(header[3:], uint16(len(chunk)))
		wire.inspect(true, header[:2])
		wire.inspect(true, header[2:])
		wire.inspect(true, chunk)
	}
	wire.readClosed(io.EOF)
	wire.readClosed(io.EOF)
	if !strings.Contains(trace.log(), "SNI diagnostic.example · ALPN 提议 h2、http/1.1") ||
		strings.Count(trace.log(), "入口 TCP 流读取到 EOF") != 1 || len(trace.steps) != 2 {
		t.Fatalf("分段的 Hello 或对端关闭记录不完整：\n%s", trace.log())
	}
	for _, step := range trace.steps {
		if len(step.Events) != 1 || !step.Events[0].PacketTTLUnavailable || step.Events[0].Address != wire.address {
			t.Fatalf("步骤必须标明读取不到 IP TTL 并保留真实对端：%+v", step)
		}
	}
}

func TestDiagnosisTargetTLSReportsNegotiatedALPN(t *testing.T) {
	t.Cleanup(ca.ResetCertificate)
	for _, tc := range []struct {
		name  string
		http2 bool
		alpn  string
	}{{name: "h2", http2: true, alpn: "h2"}, {name: "无 ALPN", alpn: "未协商"}} {
		t.Run(tc.name, func(t *testing.T) {
			target := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			}))
			target.EnableHTTP2 = tc.http2
			if !tc.http2 {
				target.TLS = &stdtls.Config{NextProtos: []string{}}
			}
			target.StartTLS()
			defer target.Close()
			cert := target.Certificate()
			encoded := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
			if err := ca.AddCertificate(string(encoded)); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", target.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			run := &diagnosisRun{}
			rsp, err := requestThroughConn(run.requestContext(ctx), conn, "https://"+cert.DNSNames[0]+"/", http.MethodHead)
			if err != nil {
				t.Fatal(err)
			}
			_ = rsp.Body.Close()
			run.mu.Lock()
			defer run.mu.Unlock()
			var targetTLS string
			for _, step := range run.value.Steps {
				if step.ID == "target_tls" && step.Status == "ok" {
					targetTLS = step.Message
				}
			}
			if rsp.StatusCode != http.StatusNoContent || !strings.HasSuffix(targetTLS, "协商 ALPN "+tc.alpn) {
				t.Fatalf("目标站返回 %d，握手详情 %q，应为 %s", rsp.StatusCode, targetTLS, tc.alpn)
			}
		})
	}
}

func newTraceVless(t *testing.T, listener net.Listener, fingerprint string, verify bool, f *tlsTraceFixture) C.Proxy {
	t.Helper()
	host, p, _ := net.SplitHostPort(listener.Addr().String())
	port, _ := strconv.Atoi(p)
	m := map[string]any{"name": "诊断", "type": "vless", "server": host, "port": port, "uuid": "147a32dc-db94-47ce-a2a5-ed60f5517d64", "tls": true, "servername": "example.com", "skip-cert-verify": !verify, "alpn": []string{"http/1.1"}}
	if fingerprint != "" {
		m["client-fingerprint"] = fingerprint
	}
	active, err := adapter.ParseProxy(m)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { active.Close() })
	raw, err := yaml.Marshal(map[string]any{"proxies": []any{m}})
	if err != nil {
		t.Fatal(err)
	}
	probe, release := instrumentDiagnosisProxy(active, raw, f.emit)
	t.Cleanup(release)
	if probe == active {
		t.Fatal("测试未走握手观测路径")
	}
	return probe
}

func TestNodeDiagnosisVlessTLSStallPublishesBeforeTimeout(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		c, err := l.Accept()
		if err == nil {
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(3 * time.Second))
			io.Copy(io.Discard, c)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	f := &tlsTraceFixture{events: make(chan struct{}, 3)}
	probe := newTraceVless(t, l, "", false, f)
	dialDone := make(chan error, 1)
	go func() {
		m, _ := metadataForURL("http://127.0.0.1/test")
		c, e := probe.DialContext(ctx, m)
		if c != nil {
			c.Close()
		}
		dialDone <- e
	}()
	select {
	case <-f.events:
	case <-ctx.Done():
		t.Fatal("握手卡住时未收到实时事件")
	}
	if !strings.Contains(f.log(), "node_tls running 已向节点发送 TLS ClientHello") {
		t.Fatal(f.log())
	}
	cancel()
	if err := <-dialDone; err == nil || !strings.Contains(f.log(), "未收到节点返回的 TLS 数据") {
		t.Fatalf("%v\n%s", err, f.log())
	}
	<-serverDone
}

func TestNodeDiagnosisRealQUICStreamEvidence(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		t.Run(kind, func(t *testing.T) {
			fixture := newPreviewQUICFixture(t, kind)
			cfg := fixture.configuration("1.1.1.1", "fixture-password")
			raw, err := decodePreviewConfig([]byte(cfg))
			if err != nil {
				t.Fatal(err)
			}
			node, _, _, err := previewNodeFromConfig(raw, "QUIC")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			proxy, release, err := newPreviewQUICCandidate(ctx, node, netip.MustParseAddr("127.0.0.1"), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer release()
			url := "http://target.invalid/generate_204"
			m, _ := metadataForURL(url)
			c, err := proxy.DialContext(ctx, m)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			trace := &tlsTraceFixture{events: make(chan struct{}, 1)}
			stream := observeNodeProtocolConn(ctx, proxy.Type(), previewQUICStream{c}, trace.emit)
			resp, err := requestThroughConn(ctx, stream, url, http.MethodHead)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			log := trace.log()
			if resp.StatusCode != 204 || !strings.Contains(log, "QUIC 双向流 #") || !strings.Contains(log, "TLS 1.3") ||
				strings.Contains(log, "fixture-password") || strings.Contains(log, "密码套件 TLS_") {
				t.Fatalf("实际流观测不正确：%d，%s", resp.StatusCode, log)
			}
			if kind == "hysteria2" && (!strings.Contains(log, "通过 HTTP/3 鉴权") || !strings.Contains(log, "成功的 TCP 转发响应")) {
				t.Fatal(log)
			}
		})
	}
}

func TestNodeDiagnosisFirstEOFDoesNotClaimAuthenticationFailure(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	trace := &tlsTraceFixture{}
	conn := observeNodeProtocolConn(context.Background(), C.Vless, client, trace.emit)
	server.Close()
	var b [1]byte
	if _, err := conn.Read(b[:]); err != io.EOF {
		t.Fatal(err)
	}
	message := trace.log()
	if !strings.Contains(message, "protocol info") || !strings.Contains(message, "EOF") ||
		strings.Contains(message, "authentication") || strings.Contains(message, "protocol error") {
		t.Fatal(message)
	}
}

func TestNodeDiagnosisVlessVisionKeepsActiveAdapter(t *testing.T) {
	node := map[string]any{"name": "Vision", "type": "vless", "server": "127.0.0.1", "port": 443,
		"uuid": "147a32dc-db94-47ce-a2a5-ed60f5517d64", "flow": "xtls-rprx-vision", "tls": true}
	p, err := adapter.ParseProxy(node)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	config, err := yaml.Marshal(map[string]any{"proxies": []any{node}})
	if err != nil {
		t.Fatal(err)
	}
	trace := &tlsTraceFixture{}
	actual, release := instrumentDiagnosisProxy(p, config, trace.emit)
	defer release()
	if actual != p {
		t.Fatal("Vision 流控需要保留原 socket 能力和活动实例")
	}
}
