package coreadapter

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/metacubex/mihomo/tunnel/statistic"
	M "github.com/metacubex/sing/common/metadata"
)

func previewEngine(t *testing.T) *Engine {
	t.Helper()
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	return e
}

func previewConfig(port int, server string) string {
	return fmt.Sprintf("proxies: [{name: Local, type: socks5, server: '%s', port: %d}]\nrules: ['MATCH,DIRECT']\n", server, port)
}

func TestPreviewDelayStoppedUsesRealProtocolWithoutRuntimeOrDNSChanges(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	e := previewEngine(t)
	// IP 字面量入口无需域名解析，订阅中的 DNS 配置不影响其测速能力。
	configuration := previewConfig(upstream.Port, "127.0.0.1") + "dns:\n  nameserver: ['https://dns.example.invalid/dns-query']\n  default-nameserver: [223.5.5.5]\n  proxy-server-nameserver: ['tls://dns.example.invalid']\n  nameserver-policy: {'+.example.invalid': ['https://dns.example.invalid/dns-query']}\n  enhanced-mode: fake-ip\n  use-hosts: true\n"
	beforeFiles, _ := os.ReadDir(e.dataDir)
	// 停核后节点索引为空，节点、provider 和健康记录需直接从 Mihomo 读取。
	beforeProxies := maps.Clone(tunnel.Proxies())
	beforeProviders := maps.Clone(tunnel.Providers())
	beforeResolver, beforeHosts := resolver.ProxyServerHostResolver, resolver.DefaultHosts
	beforeSelections := currentSelections()
	histories := func() []byte {
		values := map[string]any{}
		for name, proxy := range tunnel.Proxies() {
			values[name] = proxy.DelayHistory()
		}
		for providerName, provider := range tunnel.Providers() {
			for _, proxy := range provider.Proxies() {
				values[providerName+"/"+proxy.Name()] = proxy.DelayHistory()
			}
		}
		encoded, _ := json.Marshal(values)
		return encoded
	}
	beforeHistory := histories()
	up, down := statistic.DefaultManager.Total()
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local", Revision: "candidate-7", URL: target.URL, Timeout: 1000})
	if !reply.OK || reply.Data.(map[string]any)["delay"].(float64) < 1 || reply.Data.(map[string]any)["revision"] != "candidate-7" || accepted.Load() != 1 {
		t.Fatalf("独立测速没有通过真实 SOCKS 节点：%+v", reply)
	}
	if e.state != "stopped" || e.generation != 0 || e.current != nil || e.mixedTCP != nil || len(e.localListeners) != 0 || e.systemProxy || tunActive() {
		t.Fatal("独立测速启动了核心或本地代理")
	}
	if !maps.Equal(tunnel.Proxies(), beforeProxies) || !maps.Equal(tunnel.Providers(), beforeProviders) || resolver.ProxyServerHostResolver != beforeResolver || resolver.DefaultHosts != beforeHosts || !reflect.DeepEqual(currentSelections(), beforeSelections) {
		t.Fatal("独立测速改写了全局节点、选择或 DNS")
	}
	if !bytes.Equal(beforeHistory, histories()) {
		t.Fatal("临时节点的测速结果写入了旧节点的健康历史")
	}
	afterUp, afterDown := statistic.DefaultManager.Total()
	if up != afterUp || down != afterDown {
		t.Fatal("独立测速混入用户转发流量统计")
	}
	afterFiles, _ := os.ReadDir(e.dataDir)
	if len(beforeFiles) != len(afterFiles) {
		t.Fatal("独立测速创建了 provider、缓存或配置文件")
	}
	if _, err := os.Stat(filepath.Join(e.dataDir, "core-settings.json")); !os.IsNotExist(err) {
		t.Fatal("独立测速写入了本地偏好")
	}
}

func TestPreviewDelayLargeConfigPreprocessingDoesNotConsumeNetworkBudget(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	e := previewEngine(t)
	var configuration strings.Builder
	configuration.WriteString(previewConfig(upstream.Port, "127.0.0.1"))
	// 大型 YAML 元数据用于验证配置预处理不占用测速的网络超时预算。
	configuration.WriteString("metadata:\n")
	for i := 0; i < 12000; i++ {
		fmt.Fprintf(&configuration, "  item_%05d: {label: configuration-preprocessing, value: %d}\n", i, i)
	}
	started := time.Now()
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration.String(), Name: "Local", URL: target.URL, Timeout: 50})
	if !reply.OK || accepted.Load() != 1 {
		t.Fatalf("尚未拨号的配置处理消耗了网络预算或没有执行真实节点请求：%+v", reply)
	}
	if time.Since(started) <= 50*time.Millisecond {
		t.Fatal("大型配置未超过网络预算，回归样例没有覆盖预处理与网络时间分离")
	}
	if e.state != "stopped" || e.generation != 0 || e.current != nil {
		t.Fatal("独立测速的大型配置被应用到运行核心")
	}
}

func TestPreviewDelayBatchSharesOnlyTheSamePreparedConfig(t *testing.T) {
	settings, err := json.Marshal(defaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	var memo previewConfigMemo
	options := previewDelayOptions{Config: previewConfig(7890, "127.0.0.1")}
	type result struct {
		config *preparedPreviewConfig
		err    error
	}
	const nodes = 8
	results := make(chan result, nodes)
	for index := range nodes {
		go func() {
			request := options
			request.Name = strconv.Itoa(index)
			plan, err := memo.prepare(context.Background(), request, settings, nil)
			results <- result{plan, err}
		}()
	}
	before := <-results
	if before.err != nil || before.config == nil {
		t.Fatalf("首次合成失败：%v", before.err)
	}
	for range nodes - 1 {
		if after := <-results; after.err != nil || after.config != before.config {
			t.Fatalf("同一批节点没有共用配置：%v", after.err)
		}
	}
	options.CustomOverride = "unified-delay: false"
	after, err := memo.prepare(context.Background(), options, settings, nil)
	if err != nil || after == before.config || after.raw["unified-delay"] != false {
		t.Fatalf("调整覆写后使用了旧配置：%v", err)
	}
	physical, err := memo.prepare(context.Background(), options, settings, []string{"127.0.0.1:53"})
	if err != nil || physical == after {
		t.Fatalf("物理 DNS 变化后使用了旧配置：%v", err)
	}
}

func TestDelayRejectsPreviousCoreInstance(t *testing.T) {
	e := previewEngine(t)
	for _, method := range []string{"core.previewDelay", "core.delay"} {
		reply := featureCall(t, e, method, map[string]string{"name": "Local", "expectedInstanceId": "previous-core"})
		if reply.OK || reply.Error == nil || reply.Error.Code != "STALE_OPERATION" {
			t.Fatalf("%s 没有拒绝旧内核测速请求：%+v", method, reply)
		}
	}
}

func TestPreviewDelayRejectsLiveCoreAndKeepsForwardingHistorySelectionAndCounters(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	configuration := previewConfig(upstream.Port, "127.0.0.1")
	e := featureEngine(t, configuration)
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "before-preview")
	proxy := allProxies()["Local"]
	history, selection, generation := proxy.DelayHistory(), currentSelections(), e.generation
	current, upBase, downBase := e.current, e.upBase, e.downBase
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local"})
	if reply.OK || reply.Error.Code != "PREVIEW_NOT_STOPPED" {
		t.Fatalf("运行中的核心错误进入独立测速：%+v", reply)
	}
	if e.current != current || e.generation != generation || e.upBase != upBase || e.downBase != downBase || !reflect.DeepEqual(proxy.DelayHistory(), history) || !reflect.DeepEqual(currentSelections(), selection) {
		t.Fatal("拒绝独立测速影响了活动节点或统计基线")
	}
	assertEcho(t, connection, "after-preview-refused")
}

func TestPreviewDelayDesiredOverridesAndDependenciesDoNotFallBackToDirect(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	e := previewEngine(t)
	base := previewConfig(upstream.Port, "127.0.0.1")
	for _, extra := range []string{
		"dialer-proxy: Other", "interface-name: private0", "routing-mark: 123", "ech-opts: {enable: true}",
		"certificate: /private/client.pem", "private-key: /private/key.pem", "plugin: obfs", "network: grpc", "smux: {enabled: true}",
		"Dialer_Proxy: Other", "Network: grpc", "Smux: {Enabled: true}", "PRIVATE_KEY: /private/key.pem",
	} {
		configuration := strings.Replace(base, "port: ", extra+", port: ", 1)
		reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local"})
		if reply.OK || reply.Error.Code != "PREVIEW_UNSUPPORTED" {
			t.Fatalf("%s 被静默绕过：%+v", extra, reply)
		}
	}
	provider := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: "proxy-providers: {remote: {type: http, url: 'https://must-not-fetch.invalid'}}", Name: "Remote"})
	if provider.OK || provider.Error.Code != "PREVIEW_UNSUPPORTED" || accepted.Load() != 0 {
		t.Fatalf("provider-only 节点错误使用直连或发出请求：%+v", provider)
	}
	for _, state := range []string{"starting", "error", "unknown", ""} {
		e.state = state
		reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: base, Name: "Local"})
		if reply.OK || reply.Error.Code != "PREVIEW_NOT_STOPPED" || accepted.Load() != 0 {
			t.Fatalf("非明确 stopped 的状态 %q 执行了网络请求：%+v", state, reply)
		}
	}
	e.state = "stopped"
	// 合成后的配置应包含偏好中保存的 hosts 覆写。
	if reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"overrides": map[string]any{"hosts": map[string]any{"entry.invalid": "127.0.0.1"}}}}); !reply.OK {
		t.Fatal(reply.Error)
	}
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: base, Name: "Local"})
	if reply.OK || reply.Error.Code != "PREVIEW_UNSUPPORTED" || !strings.Contains(reply.Error.Message, "hosts") {
		t.Fatalf("未使用待应用的本地 hosts 覆写：%+v", reply)
	}
	if reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"overrides": nil, "dns": map[string]any{"proxy-server-nameserver-policy": map[string]any{"entry.invalid": "system"}}}}); !reply.OK {
		t.Fatal(reply.Error)
	}
	reply = featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: previewConfig(upstream.Port, "entry.invalid"), Name: "Local"})
	if reply.OK || reply.Error.Code != "PREVIEW_UNSUPPORTED" || accepted.Load() != 0 {
		t.Fatalf("自定义 DNS policy 被绕过：%+v", reply)
	}
}

func TestPreviewDelayPrivateUDPDNSIsUsedWithoutInstallingResolver(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	dnsAddress := startFeatureDNS(t, "127.0.0.1")
	e := previewEngine(t)
	configuration := previewConfig(upstream.Port, "private-entry.invalid") + fmt.Sprintf("dns:\n  respect-rules: true\n  nameserver: ['https://irrelevant-fallback.invalid/dns-query']\n  proxy-server-nameserver: ['udp://%s']\n  fallback: ['https://irrelevant-fallback.invalid/dns-query']\n  nameserver-policy: {'+.private-entry.invalid': ['https://irrelevant-fallback.invalid/dns-query']}\n", dnsAddress)
	before := resolver.ProxyServerHostResolver
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local", URL: target.URL, Timeout: 1000})
	if !reply.OK || accepted.Load() != 1 || resolver.ProxyServerHostResolver != before || e.current != nil || e.generation != 0 {
		t.Fatalf("入口域名没有用私有 UDP 解析器：%+v", reply)
	}
	configuration = strings.Replace(configuration, "udp://", "quic://", 1)
	reply = featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local", URL: target.URL, Timeout: 1000})
	if reply.OK || reply.Error.Code != "PREVIEW_UNSUPPORTED" || accepted.Load() != 1 {
		t.Fatalf("未支持的解析依赖被悄悄替换成系统解析：%+v", reply)
	}
}

func TestPreviewDelayInlineAndLocalUnifiedDelayKeepGlobalSettings(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	var heads atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { heads.Add(1); w.WriteHeader(204) }))
	defer target.Close()
	e := previewEngine(t)
	previousUnified := adapter.UnifiedDelay.Load()
	if reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"unifiedDelay": true}}); !reply.OK {
		t.Fatal(reply.Error)
	}
	configuration := fmt.Sprintf("proxy-providers:\n  local:\n    type: inline\n    payload: [{name: Inline, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, use: [local]}]\n", upstream.Port)
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Inline", URL: target.URL, Timeout: 1000})
	if !reply.OK || heads.Load() != 2 || accepted.Load() != 1 || adapter.UnifiedDelay.Load() != previousUnified || e.current != nil || e.state != "stopped" {
		t.Fatalf("inline/统一延迟未独立执行或影响全局测速：%+v heads=%d", reply, heads.Load())
	}
}

func TestPreviewDelayTimeoutStartCancellationAndPhysicalClose(t *testing.T) {
	const workers = 12
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	entered, closed := make(chan struct{}, workers), make(chan struct{}, workers)
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer connection.Close()
				entered <- struct{}{}
				io.Copy(io.Discard, connection)
				closed <- struct{}{}
			}()
		}
	}()
	e := previewEngine(t)
	configuration := previewConfig(listener.Addr().(*net.TCPAddr).Port, "127.0.0.1")
	// SOCKS 握手无响应时，请求超时应关闭底层连接。
	reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local", Timeout: 40})
	if reply.OK || reply.Error.Code != "DELAY_TIMEOUT" {
		t.Fatalf("真实等待没有按预算超时：%+v", reply)
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("独立超时没有关闭底层连接")
	}
	<-entered
	results := make(chan Reply, workers)
	for range workers {
		go func() {
			results <- featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local", Timeout: 30000})
		}()
	}
	for range workers {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("独立测速没有到达受控上游")
		}
	}
	// 即使连接候选无效也会取消前一轮探测，防止回到 stopped 后接收过期结果。
	featureCall(t, e, "core.start", StartOptions{Config: "[invalid yaml"})
	for range workers {
		select {
		case result := <-results:
			if result.OK || result.Error.Code != "STALE_OPERATION" {
				t.Fatalf("连接变更后仍接受独立测速结果：%+v", result)
			}
		case <-time.After(time.Second):
			t.Fatal("点击连接被独立网络请求阻塞")
		}
		select {
		case <-closed:
		case <-time.After(time.Second):
			t.Fatal("取消没有关闭临时连接")
		}
	}
	if len(e.previewCancels) != 0 {
		t.Fatal("独立测速取消函数泄漏")
	}
}

// 本地 AnyTLS 和 VLESS 服务分别验证 TLS、鉴权和 HTTP HEAD 请求，
// 仅 TCP 连接成功不足以判定节点可用。
func TestPreviewDelayRealAnyTLSAndVLESSTLSPreserveSNIAndCloseSession(t *testing.T) {
	seed := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	certificate := seed.TLS.Certificates[0]
	seed.Close()
	pin := sha256.Sum256(certificate.Certificate[0])
	for _, kind := range []string{"anytls", "vless"} {
		t.Run(kind, func(t *testing.T) {
			// 叶证书指纹匹配时内核跳过域名校验。测试服务端在握手阶段拒绝错误的 SNI，
			// 避免握手后断流导致 AnyTLS 关闭流时的写超时被误判为 TLS 错误。
			var rejectedSNI atomic.Bool
			listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
				Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12,
				GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
					if hello.ServerName != "example.com" {
						rejectedSNI.Store(hello.ServerName == "wrong.invalid")
						return nil, fmt.Errorf("服务端拒绝 SNI %q", hello.ServerName)
					}
					return nil, nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			finished := make(chan string, 4)
			go func() {
				for {
					connection, err := listener.Accept()
					if err != nil {
						return
					}
					go func() {
						defer connection.Close()
						connection.SetDeadline(time.Now().Add(3 * time.Second))
						tlsConnection := connection.(*tls.Conn)
						if err := tlsConnection.Handshake(); err != nil {
							finished <- "tls-error"
							return
						}
						if tlsConnection.ConnectionState().ServerName != "example.com" {
							finished <- "wrong-sni"
							return
						}
						if kind == "anytls" {
							header := make([]byte, 34)
							if _, err := io.ReadFull(connection, header); err != nil {
								return
							}
							auth := sha256.Sum256([]byte("fixture-password"))
							if !bytes.Equal(header[:32], auth[:]) {
								finished <- "wrong-auth"
								return
							}
							if _, err := io.CopyN(io.Discard, connection, int64(binary.BigEndian.Uint16(header[32:]))); err != nil {
								return
							}
							var factory atomic.Pointer[padding.PaddingFactory]
							padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
							server := session.NewServerSession(connection, func(stream *session.Stream) {
								defer stream.Close()
								if destination, err := M.SocksaddrSerializer.ReadAddrPort(stream); err != nil || destination.Fqdn != "target.invalid" {
									return
								}
								if err := stream.HandshakeSuccess(); err != nil {
									return
								}
								previewServeHEAD(stream)
							}, &factory)
							server.Run()
							server.Close()
						} else {
							header := make([]byte, 18)
							if _, err := io.ReadFull(connection, header); err != nil {
								return
							}
							if header[0] != 0 || !bytes.Equal(header[1:17], bytes.Repeat([]byte{0x11}, 16)) {
								finished <- "wrong-auth"
								return
							}
							io.CopyN(io.Discard, connection, int64(header[17]))
							address := make([]byte, 4)
							if _, err := io.ReadFull(connection, address); err != nil || address[0] != 1 || address[3] != 2 {
								return
							}
							var length [1]byte
							io.ReadFull(connection, length[:])
							io.CopyN(io.Discard, connection, int64(length[0]))
							connection.Write([]byte{0, 0})
							previewServeHEAD(connection)
							io.Copy(io.Discard, connection)
						}
						finished <- "closed"
					}()
				}
			}()
			e := previewEngine(t)
			port := listener.Addr().(*net.TCPAddr).Port
			identity := "password: fixture-password, sni: example.com"
			if kind == "vless" {
				identity = "uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: example.com"
			}
			configuration := fmt.Sprintf("proxies: [{name: TLS, type: %s, server: 127.0.0.1, port: %d, %s, fingerprint: '%s'}]\n", kind, port, identity, hex.EncodeToString(pin[:]))
			reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "TLS", URL: "http://target.invalid/generate_204", Timeout: 1500})
			if !reply.OK {
				t.Fatalf("真实 %s TLS/协议/HEAD 没有成功：%+v", kind, reply)
			}
			select {
			case result := <-finished:
				if result != "closed" {
					t.Fatalf("真实 TLS/SNI/鉴权失败：%s", result)
				}
			case <-time.After(time.Second):
				t.Fatal("临时 TLS 协议会话没有在测速结束后关闭")
			}
			wrong := strings.Replace(configuration, "example.com", "wrong.invalid", 1)
			reply = featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: wrong, Name: "TLS", URL: "http://target.invalid/generate_204", Timeout: 1500})
			if reply.OK || reply.Error.Code != "DELAY_FAILED" || !strings.Contains(reply.Error.Message, "TLS") {
				t.Fatalf("SNI/证书错误被放宽或伪装成功：%+v", reply)
			}
			if !rejectedSNI.Load() {
				t.Fatal("服务端没有在握手中收到并拒绝错误的 SNI")
			}
			wrongPin := strings.Replace(configuration, hex.EncodeToString(pin[:]), strings.Repeat("0", 64), 1)
			reply = featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: wrongPin, Name: "TLS", URL: "http://target.invalid/generate_204", Timeout: 1500})
			if reply.OK || reply.Error.Code != "DELAY_FAILED" || !strings.Contains(reply.Error.Message, "TLS") {
				t.Fatalf("错误证书指纹未正确拒绝：%+v", reply)
			}
		})
	}
}

func previewServeHEAD(connection net.Conn) {
	request, err := http.ReadRequest(bufio.NewReader(connection))
	if err != nil || request.Method != http.MethodHead {
		return
	}
	request.Body.Close()
	io.WriteString(connection, "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
}

func TestPreviewDialDualStackFallbackUsesRealSocketsAndClosesLateLoser(t *testing.T) {
	v6, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skip("本机未启用 IPv6 回环")
	}
	defer v6.Close()
	port := v6.Addr().(*net.TCPAddr).Port
	v4, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		t.Fatal(err)
	}
	defer v4.Close()
	closed := make(chan struct{}, 2)
	for _, listener := range []net.Listener{v6, v4} {
		go func(listener net.Listener) {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			defer connection.Close()
			connection.SetDeadline(time.Now().Add(2 * time.Second))
			io.Copy(io.Discard, connection)
			closed <- struct{}{}
		}(listener)
	}
	var active, maximum atomic.Int32
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		value := active.Add(1)
		defer active.Add(-1)
		for old := maximum.Load(); value > old && !maximum.CompareAndSwap(old, value); old = maximum.Load() {
		}
		connection, err := (&net.Dialer{}).DialContext(ctx, network, address)
		if err == nil && strings.HasPrefix(address, "[::1]") {
			// 延迟返回已建立的 IPv6 连接，模拟首选地址族的拨号在竞速结束后才完成。
			// 竞速器需关闭迟到的成功连接，避免连接遗留在无人接收的结果队列中。
			<-ctx.Done()
		}
		return connection, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	start := time.Now()
	connection, err := dialPreviewAddresses(ctx, []netip.Addr{netip.MustParseAddr("::1"), netip.MustParseAddr("127.0.0.1")}, strconv.Itoa(port), dial, previewTCPDialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(connection.RemoteAddr().String(), "127.0.0.1:") || time.Since(start) > 800*time.Millisecond || maximum.Load() != 2 {
		t.Fatal("IPv6 未完成时没有有界尝试 IPv4，或 TCP 并发超过两个")
	}
	connection.Close()
	for i := 0; i < 2; i++ {
		select {
		case <-closed:
		case <-time.After(time.Second):
			t.Fatal("赢家或晚到的未采用连接没有关闭")
		}
	}
}
