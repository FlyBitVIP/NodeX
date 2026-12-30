package coreadapter

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	D "github.com/miekg/dns"
)

func stagedEntryDNS(t *testing.T, answer func(int32) []string) (string, *atomic.Int32) {
	t.Helper()
	socket, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var requests atomic.Int32
	server := D.Server{PacketConn: socket, Handler: D.HandlerFunc(func(w D.ResponseWriter, q *D.Msg) {
		msg := new(D.Msg)
		msg.SetReply(q)
		h := q.Question[0]
		if h.Qtype == D.TypeA {
			for _, ip := range answer(requests.Add(1)) {
				msg.Answer = append(msg.Answer, &D.A{Hdr: D.RR_Header{Name: h.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 10}, A: net.ParseIP(ip)})
			}
		}
		_ = w.WriteMsg(msg)
	})}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	return socket.LocalAddr().String(), &requests
}

// 首次只发一条 TTL=10 的坏地址。确认实际 mixed 端口能在同一个普通请求中
// 强刷 DNS，连接刚刚轮换的新入口；重复给旧地址时只强刷一次。
func TestLiveNodeRefreshesFailedSingleAddressBeforeTTL(t *testing.T) {
	for _, unchanged := range []bool{false, true} {
		t.Run(fmt.Sprint(unchanged), func(t *testing.T) {
			l := serveEntryProxy(t, "127.0.0.1", 0)
			port := l.Addr().(*net.TCPAddr).Port
			ns, requests := stagedEntryDNS(t, func(n int32) []string {
				if n == 1 || unchanged {
					return []string{"127.0.0.9"}
				}
				return []string{"127.0.0.1"}
			})
			e := featureEngine(t, fmt.Sprintf("tcp-concurrent: true\nipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Rotate, type: http, server: rotate.test, port: %d}]\nrules: ['MATCH,Rotate']", ns, port))
			proxy, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", e.port))
			client := http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy), DisableKeepAlives: true}, Timeout: 3 * time.Second}
			// 内核的入站可能自行重试整个业务请求；单独直接调用正式适配器验证单次重试上界。
			if unchanged {
				result := runEntryDiagnosis(t, e, "Rotate", "http://target.invalid")
				if result.Status == "success" || requests.Load() != 2 {
					t.Fatalf("旧地址被无限重试或误报成功：%v %d", result, requests.Load())
				}
				return
			}
			resp, err := client.Get("http://target.invalid/test")
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if string(body) != "127.0.0.1" || requests.Load() != 2 {
				t.Fatalf("未强制刷新并切换到新入口：%s queries=%d", body, requests.Load())
			}
		})
	}
}

func TestAnyTLSTLSFailureRetriesBackupAndReportsFinalPeer(t *testing.T) {
	const target = "http://target.invalid/generate_204"
	for _, scenario := range []string{"live", "diagnosis", "renamed", "mixed", "stopped-delay", "stopped-diagnosis", "provider-delay", "provider-mixed", "provider-refresh", "provider-health"} {
		t.Run(scenario, func(t *testing.T) {
			var forwarded atomic.Int32
			pin, port, accepted := diagnosisAnyTLSFixtureWithTarget(t, func(c net.Conn) {
				req, err := http.ReadRequest(bufio.NewReader(c))
				if err != nil || req.Method != http.MethodHead {
					return
				}
				forwarded.Add(1)
				_, _ = io.WriteString(c, "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
			})
			ns, queries := stagedEntryDNS(t, func(int32) []string { return []string{"127.0.0.2", "127.0.0.3"} })
			bad, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.2", strconv.Itoa(port)))
			if err != nil {
				t.Fatal(err)
			}
			defer bad.Close()
			var init sync.Once
			var late net.Listener
			var badHandshakes atomic.Int32
			started := make(chan struct{})
			defer func() {
				select {
				case <-started:
					if late != nil {
						_ = late.Close()
					}
				default:
				}
			}()
			go func() {
				for {
					c, err := bad.Accept()
					if err != nil {
						return
					}
					go func() {
						defer c.Close()
						_ = c.SetDeadline(time.Now().Add(2 * time.Second))
						if _, err := bufio.NewReader(c).ReadByte(); err != nil {
							return
						}
						badHandshakes.Add(1)
						init.Do(func() {
							late, err = net.Listen("tcp4", net.JoinHostPort("127.0.0.3", strconv.Itoa(port)))
							close(started)
							if err != nil {
								return
							}
							go func() {
								for {
									c, err := late.Accept()
									if err != nil {
										return
									}
									go func() {
										defer c.Close()
										dst, err := net.Dial("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
										if err != nil {
											return
										}
										defer dst.Close()
										go io.Copy(dst, c)
										_, _ = io.Copy(c, dst)
									}()
								}
							}()
						})
						_, _ = c.Write([]byte("not TLS")) // 真实的 TLS 记录头错误；客户端必须保持指纹校验。
					}()
				}
			}()
			config := fmt.Sprintf("tcp-concurrent: true\nunified-delay: false\nipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Actual, type: anytls, server: entry-tls.test, port: %d, password: fixture-password, sni: example.com, fingerprint: '%s'}]\nproxy-groups: [{name: Select, type: select, proxies: [Actual]}]\nrules: ['MATCH,Select']", ns, port, pin)
			var refreshed atomic.Bool
			if strings.HasPrefix(scenario, "provider-") {
				provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					if scenario == "provider-refresh" && !refreshed.Load() {
						_, _ = io.WriteString(w, "proxies: [{name: Initial, type: socks5, server: 127.0.0.1, port: 1}]")
						return
					}
					fmt.Fprintf(w, "proxies: [{name: Actual, type: anytls, server: entry-tls.test, port: %d, password: fixture-password, sni: example.com, fingerprint: '%s'}]", port, pin)
				}))
				defer provider.Close()
				// 重试逻辑在 provider 覆写之后生效，使用覆写后的节点前缀和地址族。
				config = fmt.Sprintf("tcp-concurrent: true\nunified-delay: false\nipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxy-providers: {remote: {type: http, url: '%s', interval: 0, proxy: DIRECT, override: {additional-prefix: 'P-', ip-version: ipv4}, health-check: {enable: false, url: '%s', expected-status: '204'}}}\nproxy-groups: [{name: Select, type: select, use: [remote]}]\nrules: ['MATCH,Select']", ns, provider.URL, target)
			}
			var e *Engine
			if strings.HasPrefix(scenario, "stopped-") {
				e = previewEngine(t)
			} else {
				e = featureEngine(t, config)
			}
			if scenario == "provider-refresh" {
				refreshed.Store(true)
				if r := featureCall(t, e, "resources.update", map[string]any{"id": "proxy:remote"}); !r.OK {
					t.Fatal(r.Error)
				}
			}
			if scenario == "renamed" {
				// 仅修改名称时，热更新后的活动策略组应保留入口重试能力。
				generation := e.generation
				reply := featureCall(t, e, "core.start", StartOptions{
					Config: strings.ReplaceAll(config, "Actual", "Renamed"), Revision: "renamed",
					RefreshRevision: e.revision, ConfirmReconnect: true,
				})
				if !reply.OK || e.generation != generation || currentSelections()["Select"] != "Renamed" {
					t.Fatalf("仅改名应热更新节点及选择器：%+v", reply.Error)
				}
			}
			switch scenario {
			case "diagnosis", "stopped-diagnosis":
				var result NodeDiagnosis
				if scenario == "stopped-diagnosis" {
					result = stoppedDiagnosis(t, e, nodeDiagnosisOptions{Config: config, Name: "Actual", URL: target, RequestID: scenario, Timeout: 3000})
				} else {
					result = currentRPCDiagnosis(t, e, "Actual", target)
				}
				if result.Status != "success" || len(result.Steps) < 3 || result.Steps[1].ActualAddress != net.JoinHostPort("127.0.0.3", strconv.Itoa(port)) {
					t.Fatalf("首个 TCP 成功但 TLS 失败，诊断最终获选地址有误：%+v", result)
				}
				var early, final bool
				for _, a := range result.Steps[1].ConnectionAttempts {
					if strings.HasPrefix(a.Address, "127.0.0.2:") && a.FirstResponse && a.Status == "protocol_failed" && a.Error != "" {
						early = true
					}
					if strings.HasPrefix(a.Address, "127.0.0.3:") && a.Status == "selected" {
						final = true
					}
				}
				if !early || !final {
					t.Fatal(result.Steps[1])
				}
				var handshakeError bool
				for _, event := range result.Steps[1].Events {
					if event.Status == "error" && strings.HasPrefix(event.Address, "127.0.0.2:") && strings.Contains(event.Message, "TLS") {
						handshakeError = true
					}
				}
				if !handshakeError {
					t.Fatalf("坏入口缺少协议错误原因：%+v", result.Steps[1].Events)
				}
				failedPeer := net.JoinHostPort("127.0.0.2", strconv.Itoa(port))
				handshake := slices.IndexFunc(result.Steps, func(s DiagnosisStep) bool { return s.ID == "node_tls" })
				if handshake < 0 {
					t.Fatal("缺少节点 TLS 握手阶段")
				}
				tlsStep := result.Steps[handshake]
				if tlsStep.HandshakeAddress == nil || *tlsStep.HandshakeAddress != result.Steps[1].ActualAddress ||
					!slices.ContainsFunc(tlsStep.Events, func(event DiagnosisEvent) bool { return event.Address == failedPeer && event.Status == "error" }) ||
					!slices.ContainsFunc(tlsStep.Events, func(event DiagnosisEvent) bool {
						return event.Address == *tlsStep.HandshakeAddress && event.Status == "ok"
					}) {
					t.Fatalf("握手明细必须区分失败与成功的实际对端：%+v", tlsStep)
				}
			case "mixed", "provider-mixed":
				localProxy, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", e.port))
				client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(localProxy), DisableKeepAlives: true}, Timeout: 3 * time.Second}
				response, err := client.Head(target)
				if err != nil {
					t.Fatal(err)
				}
				_ = response.Body.Close()
				if response.StatusCode != http.StatusNoContent {
					t.Fatal(response.Status)
				}
			case "stopped-delay":
				if reply := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: config, Name: "Actual", URL: target, Timeout: 3000}); !reply.OK {
					t.Fatal(reply.Error)
				}
			case "provider-health":
				provider := e.current.Providers["remote"]
				provider.HealthCheck()
				peers := provider.Proxies()
				if len(peers) != 1 || peers[0].Name() != "P-Actual" || len(peers[0].DelayHistory()) == 0 || !peers[0].AliveForTestUrl(target) {
					t.Fatalf("动态节点覆写或真实健康检测失败，坏入口握手 %d 次，目标收到 %d 次", badHandshakes.Load(), forwarded.Load())
				}
			default:
				name := "Select"
				if strings.HasPrefix(scenario, "provider-") {
					name = "P-Actual"
				}
				if reply := featureCall(t, e, "core.delay", map[string]any{"name": name, "url": target, "timeout": 3000}); !reply.OK {
					t.Fatalf("测速失败：%+v（TLS错误=%d 目标收到=%d）", reply.Error, badHandshakes.Load(), forwarded.Load())
				}
			}
			// 竞速时较慢的备用 TCP 也可能在被放弃前完成三次握手。只有服务端
			// 验证凭据且收到完整目标 HTTP 请求才算转发，不能以 Accept 计数代替。
			if badHandshakes.Load() != 1 || forwarded.Load() != 1 || queries.Load() != 1 {
				t.Fatalf("未在同一 RRset 内且恰好转发一次: TLS错误=%d TCP接受=%d 目标收到=%d DNS=%d", badHandshakes.Load(), accepted.Load(), forwarded.Load(), queries.Load())
			}
		})
	}
}

func TestLiveDiagnosisReportsBothDNSRoundsAndTheActualNewPeer(t *testing.T) {
	proxy := serveEntryProxy(t, "127.0.0.1", 0)
	port := proxy.Addr().(*net.TCPAddr).Port
	ns, requests := stagedEntryDNS(t, func(n int32) []string {
		if n == 1 {
			return []string{"127.0.0.9"}
		}
		return []string{"127.0.0.1"}
	})
	e := featureEngine(t, fmt.Sprintf("tcp-concurrent: true\nipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Report, type: http, server: live-refresh.test, port: %d}]\nrules: ['MATCH,Report']", ns, port))
	report := currentRPCDiagnosis(t, e, "Report", "http://target.invalid/test")
	if report.Status != "success" || len(report.Steps) < 2 {
		t.Fatal(report)
	}
	dns, connect := report.Steps[0], report.Steps[1]
	if requests.Load() != 2 || len(dns.Addresses) != 1 || dns.Addresses[0] != "127.0.0.1" || dns.Resolution == nil || len(dns.Resolution.Upstreams["127.0.0.1"]) != 1 || connect.ActualAddress != proxy.Addr().String() {
		t.Fatal(report)
	}
	first, second := false, false
	for _, event := range dns.Events {
		if strings.Contains(event.Message, "UDP "+ns) && strings.Contains(event.Message, "TTL 10") {
			if strings.Contains(event.Message, "第 1 轮") && event.Address == "127.0.0.9" {
				first = true
			}
			if strings.Contains(event.Message, "第 2 轮") && event.Address == "127.0.0.1" {
				second = true
			}
		}
	}
	if !first || !second {
		t.Fatal(dns.Events)
	}
	t.Logf("DNS 明细 %v；TCP 明细 %v；最终对端 %s", dns.Events, connect.ConnectionAttempts, connect.ActualAddress)
}

// 通过实际 HTTP provider 下载节点。前四个入口的 TCP 端口均无服务，
// 只有 RRset 中最后一个能完成节点握手，验证正式测速和转发都能使用它。
func TestRemoteProviderReachesOnlyWorkingAddressInFive(t *testing.T) {
	for _, mode := range []string{"mixed", "delay"} {
		t.Run(mode, func(t *testing.T) {
			pin, port, accepted := diagnosisAnyTLSFixture(t)
			addresses := []string{"127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5", "127.0.0.1"}
			dns, _ := revisionDNS(t, addresses, nil, 0)
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprintf(w, "proxies: [{name: FromProvider, type: anytls, server: provider-entry.test, port: %d, sni: example.com, password: fixture-password, fingerprint: '%s'}]", port, pin)
			}))
			defer provider.Close()
			config := fmt.Sprintf("tcp-concurrent: true\nunified-delay: false\ndns: {enable: true, nameserver: ['%s']}\nproxy-providers: {remote: {type: http, url: '%s', interval: 0}}\nproxy-groups: [{name: Pick, type: select, use: [remote]}]\nrules: ['MATCH,Pick']", dns, provider.URL)
			e := featureEngine(t, config)
			const target = "http://target.invalid/generate_204"
			if mode == "mixed" {
				local, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", e.port))
				client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(local), DisableKeepAlives: true}, Timeout: 2400 * time.Millisecond}
				resp, err := client.Head(target)
				if err != nil {
					t.Fatal(err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != 204 {
					t.Fatalf("provider 节点未返回 204: %s", resp.Status)
				}
			} else if r := featureCall(t, e, "core.delay", map[string]any{"name": "FromProvider", "url": target, "timeout": 2400}); !r.OK {
				t.Fatal(r.Error)
			}
			if accepted.Load() == 0 || !slices.ContainsFunc(e.dnsRecordsCopy(), func(row DNSRecord) bool {
				return row.Domain == "provider-entry.test" && row.Type == "A" && len(row.Answers) == 5
			}) {
				t.Fatal("provider DNS 或真实 AnyTLS 转发缺少证据")
			}
			t.Logf("远程 provider 单台 DNS 返回五个入口，仅最后一个 127.0.0.1:%d 能成功转发", port)
		})
	}
}
