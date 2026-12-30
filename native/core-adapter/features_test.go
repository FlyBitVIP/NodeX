package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/profile/cachefile"
	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
	"go.yaml.in/yaml/v3"
)

func featureCall(t *testing.T, e *Engine, method string, payload any) Reply {
	t.Helper()
	data, _ := json.Marshal(payload)
	var reply Reply
	if err := json.Unmarshal([]byte(e.Invoke(method, string(data))), &reply); err != nil {
		t.Fatal(err)
	}
	return reply
}

func freeFeaturePort(t *testing.T) int {
	t.Helper()
	port, err := chooseListenPort("127.0.0.1", 0, true)
	if err != nil {
		t.Fatal(err)
	}
	return port
}

func featureEngine(t *testing.T, config string) *Engine {
	t.Helper()
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	// 通用转发测试禁用默认 DNS 监听，专用监听测试使用随机端口。
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	e.port = freeFeaturePort(t)
	if reply := featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "feature"}); !reply.OK {
		t.Fatalf("启动失败：%+v", reply.Error)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}"); cachefile.Cache().Close() })
	return e
}

func TestRealDelayProviderAndStaleRevision(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer health.Close()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "proxies:\n  - {name: Remote, type: socks5, server: 127.0.0.1, port: %d}\n", upstream.Port)
	}))
	defer provider.Close()
	e := featureEngine(t, fmt.Sprintf("proxy-providers:\n  remote: {type: http, url: '%s', interval: 0}\nproxy-groups:\n  - {name: Pick, type: select, use: [remote]}\nrules: ['MATCH,Pick']\n", provider.URL))
	for i := 0; i < 56; i++ {
		reply := featureCall(t, e, "core.delay", map[string]any{"name": "Remote", "url": health.URL, "timeout": 1000})
		if !reply.OK {
			t.Fatalf("第%d个真实provider节点测速失败：%+v", i, reply.Error)
		}
	}
	before := e.generation
	if allProxies()["Remote"] == nil || before != 1 {
		t.Fatal("测速改变了核心代次")
	}
	stale := featureCall(t, e, "core.delay", map[string]any{"name": "Remote", "url": health.URL, "expectedRevision": "other"})
	if stale.OK || stale.Error.Code != "STALE_OPERATION" {
		t.Fatalf("旧配置的测速未被隔离：%+v", stale)
	}
}

// 本地 HTTP 服务等待所有 SOCKS5 出站请求到达后再返回，
// 用于检查运行和停核两种模式下的并发测速数量。
func TestRequestedNodeConcurrencyReachesRealHTTPInBothModes(t *testing.T) {
	const workers = 16
	for _, method := range []string{"core.delay", "core.previewDelay"} {
		t.Run(method, func(t *testing.T) {
			upstream, _ := startSocksUpstream(t)
			var config strings.Builder
			config.WriteString("proxies:\n")
			for i := range workers {
				fmt.Fprintf(&config, "  - {name: Node%d, type: socks5, server: 127.0.0.1, port: %d}\n", i, upstream.Port)
			}
			config.WriteString("rules: ['MATCH,DIRECT']\n")
			var engine *Engine
			if method == "core.delay" {
				engine = featureEngine(t, config.String())
			} else {
				engine = previewEngine(t)
			}
			serverConfig := config.String()
			reached := make(chan struct{}, workers)
			release := make(chan struct{})
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				select {
				case reached <- struct{}{}:
				default:
				}
				<-release
				w.WriteHeader(http.StatusNoContent)
			}))
			defer target.Close()
			defer func() {
				select {
				case <-release:
				default:
					close(release)
				}
			}()
			results := make(chan Reply, workers)
			for i := range workers {
				go func() {
					options := map[string]any{"name": fmt.Sprintf("Node%d", i), "url": target.URL, "timeout": 10000}
					if method == "core.previewDelay" {
						options["config"] = serverConfig
					}
					results <- featureCall(t, engine, method, options)
				}()
			}
			timeout := time.After(5 * time.Second)
			for range workers {
				select {
				case <-reached:
				case reply := <-results:
					t.Fatalf("探测未到达目标：%+v", reply.Error)
				case <-timeout:
					t.Fatal("并发连接未全部到达本地目标")
				}
			}
			close(release)
			for range workers {
				if reply := <-results; !reply.OK {
					t.Fatalf("并发测速失败：%+v", reply.Error)
				}
			}
		})
	}
}

func startFeatureDNS(t *testing.T, answerIP string) string {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &D.Server{PacketConn: conn, Handler: D.HandlerFunc(func(w D.ResponseWriter, r *D.Msg) {
		m := new(D.Msg)
		m.SetReply(r)
		if answerIP == "" {
			m.Rcode = D.RcodeNameError
		} else if r.Question[0].Qtype == D.TypeA {
			m.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: r.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP(answerIP)}}
		}
		w.WriteMsg(m)
	})}
	go server.ActivateAndServe()
	t.Cleanup(func() { server.Shutdown() })
	return conn.LocalAddr().String()
}

func TestRealDelayReportsDNSErrorAndTimeout(t *testing.T) {
	dnsAddress := startFeatureDNS(t, "")
	e := featureEngine(t, fmt.Sprintf("dns:\n  nameserver: ['%s']\n  proxy-server-nameserver: ['%s']\nproxies:\n  - {name: MissingDNS, type: socks5, server: nodex-node.invalid, port: 3333}\nrules: ['MATCH,DIRECT']\n", dnsAddress, dnsAddress))
	reply := featureCall(t, e, "core.delay", map[string]any{"name": "MissingDNS", "url": "http://127.0.0.1/generate_204", "timeout": 1000})
	if reply.OK || reply.Error.Code != "DELAY_FAILED" || !strings.Contains(reply.Error.Message, "DNS") {
		t.Fatalf("真实DNS错误未暴露：%+v", reply)
	}
	e.Invoke("core.stop", "{}")
	upstream, _ := startSocksUpstream(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(150 * time.Millisecond); w.WriteHeader(204) }))
	defer health.Close()
	reply = featureCall(t, e, "core.start", StartOptions{Config: fmt.Sprintf("proxies: [{name: Slow, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']\n", upstream.Port)})
	if !reply.OK {
		t.Fatal(reply.Error)
	}
	proxyChanges := 0
	e.systemProxySetter = func(enabled bool, port int) error {
		if !enabled || port != e.port {
			t.Fatalf("测速不能关闭系统代理或切换端口：enabled=%t port=%d", enabled, port)
		}
		proxyChanges++
		return nil
	}
	if reply = featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	before := e.snapshotLocked()
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	reply = featureCall(t, e, "core.delay", map[string]any{"name": "Slow", "url": health.URL, "timeout": 30})
	if reply.OK || reply.Error.Code != "DELAY_TIMEOUT" || !strings.Contains(reply.Error.Message, "超时") {
		t.Fatalf("真实超时被伪装成功：%+v", reply)
	}
	after := e.snapshotLocked()
	if proxyChanges != 1 || after.State != "running" || !after.SystemProxy || after.Tun != before.Tun || after.Generation != before.Generation {
		t.Fatal("节点超时不能关闭网络接管或重启内核")
	}
	assertEcho(t, connection, "timeout-preserves-current-forwarding")
	// 信任链不包含该自签名证书，TLS 校验失败应导致测速失败。
	untrusted := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer untrusted.Close()
	reply = featureCall(t, e, "core.delay", map[string]any{"name": "Slow", "url": untrusted.URL, "timeout": 1000})
	if reply.OK || reply.Error.Code != "DELAY_FAILED" || !strings.Contains(reply.Error.Message, "TLS") {
		t.Fatalf("真实TLS错误未保留或被放宽证书验证：%+v", reply)
	}
	e.logMu.Lock()
	logs := e.logs.page(0, 0, e.logs.ordered.Len()).Rows
	e.logMu.Unlock()
	if len(logs) < 2 || !strings.Contains(logs[len(logs)-1].Message, "Slow") {
		t.Fatal("测速错误未留诊断日志")
	}
}

func TestSettingsPersistenceStagingCancelOverrideAndForwarding(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	configuration := fmt.Sprintf("ipv6: false\nproxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']\n", upstream.Port)
	e := featureEngine(t, configuration)
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	assertEcho(t, conn, "before")
	reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ipv6": true, "testTimeout": 9000, "logLevel": "debug"}})
	if !reply.OK || !e.settingsReconnectLocked() || e.generation != 1 {
		t.Fatalf("设置没有暂存：%+v", reply)
	}
	assertEcho(t, conn, "settings-do-not-close")
	featureCall(t, e, "core.mode", map[string]string{"mode": "direct"})
	if e.current.General.IPv6 {
		t.Fatal("模式热切换错误地提前应用暂存的IPv6设置")
	}
	reply = featureCall(t, e, "core.start", StartOptions{Config: configuration, Revision: "feature", ConfirmReconnect: true, Mode: "direct"})
	if !reply.OK || !e.current.General.IPv6 || e.settingsReconnectLocked() || e.generation != 2 {
		t.Fatalf("同版本显式重连没有应用有效设置：%+v", reply)
	}
	reply = featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ipv6": nil}})
	if !reply.OK || !e.settingsReconnectLocked() {
		t.Fatal("null没有恢复沿用订阅的待应用状态")
	}
	reply = featureCall(t, e, "core.start", StartOptions{Config: configuration, Revision: "feature", ConfirmReconnect: true, Mode: "direct"})
	if !reply.OK || e.current.General.IPv6 || e.settingsReconnectLocked() {
		t.Fatalf("取消覆盖没有恢复原订阅参数：%+v", reply)
	}
	loaded, err := loadSettings(e.dataDir)
	if err != nil || loaded.TestTimeout != 9000 || loaded.IPv6 != nil {
		t.Fatalf("设置没有持久化：%+v %v", loaded, err)
	}
	before, _ := os.ReadFile(filepath.Join(e.dataDir, "core-settings.json"))
	bad := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"testUrl": "file:///private", "requiresReconnect": false}})
	after, _ := os.ReadFile(filepath.Join(e.dataDir, "core-settings.json"))
	if bad.OK || string(before) != string(after) {
		t.Fatal("无效设置覆盖了成功文件")
	}
}

func TestMissingDNSUsesSystemAndExplicitDNSIsPreserved(t *testing.T) {
	for _, input := range []string{"rules: ['MATCH,DIRECT']\n", "dns: {nameserver: ['127.0.0.1:5533'], ipv6: true}\nrules: ['MATCH,DIRECT']\n"} {
		data, _, err := normalizeConfig(input, "rule", false)
		if err != nil {
			t.Fatal(err)
		}
		var config map[string]any
		yaml.Unmarshal(data, &config)
		dns := config["dns"].(map[string]any)
		names := dns["nameserver"].([]any)
		if strings.HasPrefix(input, "dns:") {
			if names[0] != "127.0.0.1:5533" || dns["ipv6"] != true {
				t.Fatal("显式订阅DNS被改写")
			}
		} else if runtime.GOOS == "darwin" || runtime.GOOS == "ios" {
			if len(names) != 2 || names[0] != "https://1.1.1.1/dns-query" || names[1] != "https://dns.google/dns-query" {
				t.Fatal("改变了 Apple 无显式 DNS 订阅的默认上游")
			}
		} else if names[0] != "system" {
			t.Fatal("无DNS订阅被绑定到外部DoH")
		}
	}
}

func TestDNSQueryRecordsAreRealAndBounded(t *testing.T) {
	dnsAddress := startFeatureDNS(t, "192.0.2.88")
	e := featureEngine(t, fmt.Sprintf("dns: {nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", dnsAddress))
	reply := featureCall(t, e, "dns.query", map[string]any{"domain": "nodex-query.test", "type": "A"})
	data, _ := json.Marshal(reply.Data)
	var result DNSRecord
	json.Unmarshal(data, &result)
	if !reply.OK || result.Rcode != "NOERROR" || len(result.Answers) != 1 || result.Answers[0] != "192.0.2.88" {
		t.Fatalf("DNS未走当前核心解析器：%+v", reply)
	}
	manual := waitDNSRecord(t, e, "nodex-query.test", "A", "exchange")
	wire := waitDNSRecord(t, e, "nodex-query.test", "A", "upstream")
	if manual.Initiator != "manual" || manual.Upstream != "" || wire.Upstream == "" || manual.Rcode != "NOERROR" {
		t.Fatalf("手动查询和传输观测混淆：%+v %+v", manual, wire)
	}
	for i := 0; i < 505; i++ {
		e.appendDNSRecord(DNSRecord{Domain: fmt.Sprint(i), Answers: []string{}})
	}
	if len(e.dnsRecordsCopy()) != 500 {
		t.Fatal("DNS记录未限制内存")
	}
	featureCall(t, e, "dns.clear", map[string]any{})
	if len(e.dnsRecordsCopy()) != 0 {
		t.Fatal("DNS记录未清空")
	}
}

func TestResourceProviderUpdatePreservesOldOnFailureAndConnection(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	var fail atomic.Bool
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			w.WriteHeader(503)
			return
		}
		fmt.Fprintf(w, "proxies: [{name: Resource-A, type: socks5, server: 127.0.0.1, port: %d}]\n", upstream.Port)
	}))
	defer provider.Close()
	e := featureEngine(t, fmt.Sprintf("proxy-providers: {remote: {type: http, url: '%s', interval: 0}}\nproxy-groups: [{name: Pick, type: select, use: [remote]}]\nrules: ['MATCH,Pick']\n", provider.URL))
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	assertEcho(t, conn, "before-resource")
	resources := e.resourcesLocked()
	var found bool
	for _, r := range resources {
		if r.ID == "proxy:remote" {
			found = r.CanUpdate && r.Count == 1 && r.Size > 0
		}
	}
	if !found {
		t.Fatalf("资源列表未暴露实际provider：%+v", resources)
	}
	if r := featureCall(t, e, "resources.update", map[string]string{"id": "proxy:remote"}); !r.OK {
		t.Fatal(r.Error)
	}
	assertEcho(t, conn, "same-resource")
	fail.Store(true)
	result := featureCall(t, e, "resources.update", map[string]string{"id": "proxy:remote"})
	if result.OK || result.Error.Code != "RESOURCE_UPDATE_FAILED" || !strings.Contains(result.Error.Message, "503") || e.resourceUpdates != 0 {
		t.Fatalf("下载失败未保留旧资源：%+v", result)
	}
	assertEcho(t, conn, "failed-resource")
	if e.generation != 1 || allProxies()["Resource-A"] == nil {
		t.Fatal("资源刷新重建或清空了核心")
	}
}

func TestHandoffPreservesSelectionAndDoesNotApplyPendingSettings(t *testing.T) {
	upstreamA, _ := startSocksUpstream(t)
	upstreamB, _ := startSocksUpstream(t)
	configuration := fmt.Sprintf("ipv6: false\nproxies:\n  - {name: A, type: socks5, server: 127.0.0.1, port: %d}\n  - {name: B, type: socks5, server: 127.0.0.1, port: %d}\nproxy-groups: [{name: Pick, type: select, proxies: [A,B]}]\nrules: ['MATCH,Pick']\n", upstreamA.Port, upstreamB.Port)
	e := featureEngine(t, configuration)
	if r := featureCall(t, e, "core.select", map[string]string{"group": "Pick", "name": "B"}); !r.OK {
		t.Fatal(r.Error)
	}
	if r := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ipv6": true}}); !r.OK {
		t.Fatal(r.Error)
	}
	handoff, err := e.ExportHandoff()
	if err != nil {
		t.Fatal(err)
	}
	// 跨进程传递的 JSON 不包含私有 settingsOverride 指针。
	data, _ := json.Marshal(handoff)
	var received RuntimeHandoff
	if err := json.Unmarshal(data, &received); err != nil {
		t.Fatal(err)
	}
	if _, err := e.RestoreHandoff(received); err == nil || e.generation != 1 {
		t.Fatal("交接在旧核心运行时覆盖了配置")
	}
	if r := featureCall(t, e, "core.stop", map[string]any{}); !r.OK {
		t.Fatal(r.Error)
	}
	if _, err := e.RestoreHandoff(received); err != nil {
		t.Fatal(err)
	}
	if e.current.General.IPv6 || !e.settingsReconnectLocked() || currentSelections()["Pick"] != "B" || e.sourceConfig != configuration {
		t.Fatalf("交接误应用暂存设置或丢失选择：%+v", e.snapshotLocked())
	}
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "after-handoff")
}

func TestFailedCandidateRestoresAppliedSettingsButKeepsPending(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	e := featureEngine(t, fmt.Sprintf("ipv6: false\nproxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,A']\n", upstream.Port))
	featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ipv6": true}})
	result := featureCall(t, e, "core.start", StartOptions{Config: "proxies: [{name: Invalid, type: socks5}]\nrules: ['MATCH,DIRECT']\n", Revision: "bad", ConfirmReconnect: true})
	if result.OK || result.Error.Code != "RELOAD_FAILED" || e.state != "running" || e.current.General.IPv6 || e.settings.IPv6 == nil || !*e.settings.IPv6 || !e.settingsReconnectLocked() {
		t.Fatalf("失败恢复误应用待确认设置：%+v", result)
	}
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "restored-old-settings")
}

func TestDNSServiceHonorsHostsEvenWhenPhysicalDNSReturnsNXDOMAIN(t *testing.T) {
	address := startFeatureDNS(t, "")
	e := featureEngine(t, fmt.Sprintf("hosts: {nodex-probe.invalid: 10.0.2.2}\ndns: {use-hosts: true, nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", address))
	featureCall(t, e, "core.mode", map[string]string{"mode": "direct"})
	query := new(D.Msg)
	query.SetQuestion("nodex-probe.invalid.", D.TypeA)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	answer, err := resolver.DefaultService.ServeMsg(ctx, query)
	if err != nil || answer == nil || len(answer.Answer) != 1 || answer.Answer[0].(*D.A).A.String() != "10.0.2.2" {
		t.Fatalf("DNS Service丢失Hosts覆盖：%v %v", answer, err)
	}
}
