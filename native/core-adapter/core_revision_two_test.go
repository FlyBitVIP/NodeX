package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	D "github.com/miekg/dns"
	"go.yaml.in/yaml/v3"
)

func revisionDNS(t *testing.T, ipv4, ipv6 []string, delayAAAA time.Duration) (string, *atomic.Int32) {
	t.Helper()
	connection, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := &D.Server{PacketConn: connection, Handler: D.HandlerFunc(func(w D.ResponseWriter, request *D.Msg) {
		calls.Add(1)
		question := request.Question[0]
		if question.Qtype == D.TypeAAAA && delayAAAA > 0 {
			time.Sleep(delayAAAA)
		}
		answer := new(D.Msg)
		answer.SetReply(request)
		if question.Qtype == D.TypeA {
			for _, ip := range ipv4 {
				answer.Answer = append(answer.Answer, &D.A{Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP(ip)})
			}
		}
		if question.Qtype == D.TypeAAAA {
			for _, ip := range ipv6 {
				answer.Answer = append(answer.Answer, &D.AAAA{Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeAAAA, Class: D.ClassINET, Ttl: 60}, AAAA: net.ParseIP(ip)})
			}
		}
		_ = w.WriteMsg(answer)
	})}
	go server.ActivateAndServe()
	t.Cleanup(func() { server.Shutdown() })
	return connection.LocalAddr().String(), &calls
}

func TestDiagnosisDNSPrecedesFailedConnectionAndManualQueryReturnsEveryIP(t *testing.T) {
	primary, primaryCalls := revisionDNS(t, []string{"198.18.0.7", "198.18.0.8"}, []string{"2001:db8::8", "2001:db8::9"}, 0)
	node, nodeCalls := revisionDNS(t, []string{"127.0.0.1", "127.0.0.2"}, []string{"::1", "2001:db8::2"}, 0)
	probe, _ := net.Listen("tcp4", "127.0.0.1:0")
	port := probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Dead, type: socks5, server: node-entry.invalid, port: %d}]\nrules: ['MATCH,DIRECT']\n", primary, node, port))
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	reply := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "Dead", "url": "http://127.0.0.1:1/", "timeout": 400})
	data, _ := json.Marshal(reply.Data)
	var result NodeDiagnosis
	json.Unmarshal(data, &result)
	if !reply.OK || result.Status != "error" || len(result.Steps) != 5 || len(result.Steps[0].Addresses) != 4 || len(result.Steps[0].Upstreams) != 0 || primaryCalls.Load() != 0 || nodeCalls.Load() < 2 {
		t.Fatalf("入口连接失败导致DNS证据丢失/错误使用主FakeDNS：%+v %+v primary=%d node=%d", reply.Error, result, primaryCalls.Load(), nodeCalls.Load())
	}
	for _, kind := range []string{"A", "AAAA"} {
		if row := waitDNSRecord(t, e, "node-entry.invalid", kind, "upstream"); !strings.Contains(row.Upstream, node) {
			t.Fatal(row)
		}
	}
	rows := e.dnsRecordsCopy()
	found := 0
	for _, row := range rows {
		if row.Domain == "node-entry.invalid" && row.Initiator == dnsInitiatorProxy {
			found++
			for _, answer := range row.Answers {
				if ip, err := netip.ParseAddr(answer); err == nil && resolver.IsFakeIP(ip) {
					t.Fatal("节点记录出现FakeIP")
				}
			}
		}
	}
	if found < 2 {
		t.Fatal("建连前A/AAAA节点解析没有记录")
	}
	// 手动查询直接读取主 DNS 的完整应答，Resolve 只会随机返回一个 IP。
	for _, kind := range []string{"A", "AAAA"} {
		r := featureCall(t, e, "dns.query", map[string]any{"domain": "manual.invalid", "type": kind})
		if !r.OK {
			t.Fatal(r.Error)
		}
		row := r.Data.(map[string]any)
		expected := 2
		if len(row["answers"].([]any)) != expected || row["upstream"] != nil || !strings.Contains(waitDNSRecord(t, e, "manual.invalid", kind, "upstream").Upstream, primary) {
			t.Fatalf("手动DNS结果/上游不全：%+v", row)
		}
	}
	if e.generation != 1 {
		t.Fatal("诊断/查询改变代次")
	}
	assertEcho(t, connection, "dns-before-dead-connection")
}

func TestDiagnosisEntryFailureDoesNotQueryBootstrapOrReplacePrimaryEvidence(t *testing.T) {
	primary, primaryCalls := revisionDNS(t, nil, nil, 0)
	bootstrap, bootstrapCalls := revisionDNS(t, []string{"192.0.2.10", "192.0.2.20"}, []string{"2001:db8::10", "2001:db8::20"}, 0)
	e := featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {enable: true, ipv6: true, enhanced-mode: fake-ip, nameserver: ['%s'], default-nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", primary, bootstrap))
	generation := e.generation
	ips, step := observeDialEntryDNS(context.Background(), "unresolved-entry.invalid", diagnosisDNSOptions{Config: e.activeConfig, Owner: e})
	if len(ips) != 0 || step.Source != "resolver" || step.Status != "not_observable" || len(step.Upstreams) != 0 || bootstrapCalls.Load() != 0 || primaryCalls.Load() != 2 || e.generation != generation {
		t.Fatalf("入口失败被 bootstrap 成功覆盖或丢失主路径证据：%+v primary=%d bootstrap=%d", step, primaryCalls.Load(), bootstrapCalls.Load())
	}
	if len(step.PrimaryUpstreams) != 0 || step.PrimaryError != "" || !strings.Contains(step.Message, "未观测到 A/AAAA 地址") || strings.Contains(step.Message, "已排除") {
		t.Fatalf("主路径失败没有直接保留：%+v", step)
	}
	for _, kind := range []string{"A", "AAAA"} {
		row := waitDNSRecord(t, e, "unresolved-entry.invalid", kind, "upstream")
		if len(row.Answers) != 0 || row.Rcode != "" || row.Error != "" || !strings.Contains(row.Upstream, primary) {
			t.Fatalf("失败响应的证据来源不准确：%+v", row)
		}
	}
	if row := waitDNSRecord(t, e, "unresolved-entry.invalid", "ANY", "lookup"); row.Initiator != dnsInitiatorProxy || len(row.Answers) != 0 || row.Rcode != "" || row.Error == "" {
		t.Fatal(row)
	}
}

func TestDiagnosisReadyAIsNotLostWhenAAAATimesOut(t *testing.T) {
	address, _ := revisionDNS(t, []string{"192.0.2.10", "192.0.2.20"}, nil, 120*time.Millisecond)
	featureEngine(t, fmt.Sprintf("ipv6: true\ndns: {ipv6: true, nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", address))
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	ips, step := observeDialEntryDNS(ctx, "slow-aaaa.invalid")
	if len(ips) != 2 || step.Status != "ok" {
		t.Fatalf("AAAA超时丢掉成功A：%+v", step)
	}
}

func TestPreviewIPVersionUsesIndependentFamilyPolicy(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	dns, _ := revisionDNS(t, []string{"127.0.0.1"}, []string{"::1"}, 0)
	e := previewEngine(t)
	for _, mode := range []string{"dual", "ipv4", "ipv4-prefer", "ipv6-prefer"} {
		configuration := fmt.Sprintf("ipv6: true\ndns: {ipv6: true, proxy-server-nameserver: ['%s']}\nproxies: [{name: Local, type: socks5, server: entry.invalid, port: %d, ip-version: %s}]\nrules: ['MATCH,DIRECT']", dns, upstream.Port, mode)
		r := featureCall(t, e, "core.previewDelay", previewDelayOptions{Config: configuration, Name: "Local", URL: target.URL, Timeout: 1500})
		if !r.OK {
			t.Fatalf("%s 无法独立测速：%+v", mode, r.Error)
		}
	}
	var order []string
	left, right := net.Pipe()
	defer right.Close()
	conn, err := dialPreviewAddresses(context.Background(), []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("::1")}, "1", func(ctx context.Context, network, address string) (net.Conn, error) {
		order = append(order, address)
		return left, nil
	}, previewTCPDialOptions{preferredFamily: 6})
	if err != nil || len(order) != 1 || order[0] != "[::1]:1" {
		t.Fatalf("IPv6优先未传到实际拨号：%v %v", order, err)
	}
	conn.Close()
	if e.generation != 0 || e.state != "stopped" || e.current != nil {
		t.Fatal("独立测速修改生命周期")
	}
}

func TestEgressRulePathCountryAndModesAreReal(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ip=8.8.4.4\nloc=SG\ncolo=NRT\n") }))
	defer target.Close()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A,DIRECT]}]\nrules: ['MATCH,Pick']", upstream.Port))
	echo := startEcho(t)
	for _, mode := range []string{"rule", "direct", "global"} {
		featureCall(t, e, "core.mode", map[string]string{"mode": mode})
		if mode == "global" {
			featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "A"})
		}
		connection := connectSocks(t, echo, e.port)
		defer connection.Close()
		assertEcho(t, connection, "before-egress-"+mode)
		before := accepted.Load()
		result := lookupEgress(context.Background(), nil, EgressResult{Mode: mode, Kind: "proxy"}, target.URL)
		if result.Status != "ok" || result.CountryCode != "SG" || result.Region != "" || result.City != "" || len(result.Chain) == 0 || (mode == "direct" && accepted.Load() != before) || (mode != "direct" && accepted.Load() <= before) {
			t.Fatalf("出口未遵循%s/伪造地区：%+v", mode, result)
		}
		assertEcho(t, connection, "egress-"+mode)
	}
	if e.generation != 1 {
		t.Fatal("查询改变代次")
	}
}

// go.mod 的 replace 只指定补丁来源，客户端显示的内核版本取自主模块依赖。
func TestMihomoLinkedVersion(t *testing.T) {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		t.Fatal("无法读取测试程序的 Go 模块信息")
	}
	for _, dep := range info.Deps {
		if dep.Path != "github.com/metacubex/mihomo" {
			continue
		}
		snapshot := NewEngine().snapshotLocked()
		if snapshot.CoreVersion != "Mihomo "+dep.Version || snapshot.CoreCommit != CoreCommit {
			t.Fatalf("内核版本与依赖不一致：展示 %q，依赖 %q", snapshot.CoreVersion, dep.Version)
		}
		return
	}
	t.Fatal("构建信息中缺少 Mihomo 依赖")
}

func TestNewCoreDefaultsDoNotOverwriteExplicitExistingValues(t *testing.T) {
	defaults := defaultSettings()
	if defaults.Overrides["global-client-fingerprint"] != nil || defaults.Overrides["etag-support"] != false || defaults.Overrides["geodata-loader"] != "memconservative" || defaults.Overrides["geo-auto-update"] != true || defaults.Overrides["geo-update-interval"] != 72 {
		t.Fatal(defaults)
	}
	path := t.TempDir()
	stored := map[string]any{"tcpConcurrent": false, "unifiedDelay": false, "overrides": map[string]any{"global-client-fingerprint": "firefox", "etag-support": true, "geodata-loader": "standard", "geo-auto-update": false, "geo-update-interval": 24}}
	data, _ := json.Marshal(stored)
	os.WriteFile(filepath.Join(path, "core-settings.json"), data, 0600)
	settings, err := loadSettings(path)
	if err != nil || settings.Overrides["global-client-fingerprint"] != nil || settings.Overrides["geo-auto-update"] != false || settings.Overrides["etag-support"] != true || *settings.TCPConcurrent || *settings.UnifiedDelay {
		t.Fatalf("新默认覆盖旧显式值：%+v %v", settings, err)
	}
	os.WriteFile(filepath.Join(path, "core-settings.json"), []byte(`{"tcpConcurrent":null,"unifiedDelay":null,"overrides":null}`), 0600)
	migrated, err := loadSettings(path)
	if err != nil || migrated.TCPConcurrent == nil || !*migrated.TCPConcurrent || migrated.UnifiedDelay == nil || !*migrated.UnifiedDelay || len(migrated.Overrides) != len(applicationCoreDefaults()) {
		t.Fatalf("旧未设置值未升级至用户要求的新默认：%+v %v", migrated, err)
	}
	migrated.Overrides = nil
	data, _, err = NewEngine().normalizeSettings("geo-auto-update: false\netag-support: true\nglobal-client-fingerprint: firefox\nrules: ['MATCH,DIRECT']", "rule", false, 0, migrated)
	if err != nil || !strings.Contains(string(data), "geo-auto-update: true") || strings.Contains(string(data), "global-client-fingerprint") {
		t.Fatalf("清空覆写后的默认配置无效：%s %v", data, err)
	}
}

func TestRetiredGlobalFingerprintPreservesSubscriptionNodesAndPreview(t *testing.T) {
	const subscription = `global-client-fingerprint: chrome
proxies:
  - {name: Native, type: trojan, server: 127.0.0.1, port: 443, password: test}
  - {name: Custom, type: trojan, server: 127.0.0.1, port: 443, password: test, client-fingerprint: firefox}
proxy-groups: [{name: Pick, type: select, proxies: [Native, Custom]}]
rules: ['MATCH,Pick']
`
	normalized, _, err := NewEngine().normalizeSettings(subscription, "rule", false, 0, defaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	var source, effective map[string]any
	if err := yaml.Unmarshal([]byte(subscription), &source); err != nil {
		t.Fatal(err)
	}
	if err := yaml.Unmarshal(normalized, &effective); err != nil {
		t.Fatal(err)
	}
	if _, exists := effective["global-client-fingerprint"]; exists {
		t.Fatal("运行配置仍携带已移除的全局 TLS 指纹")
	}
	for _, key := range []string{"proxies", "proxy-groups", "rules"} {
		if !reflect.DeepEqual(source[key], effective[key]) {
			t.Fatalf("迁移修改了订阅字段 %s", key)
		}
	}
	for _, input := range [][]byte{[]byte(subscription), normalized} {
		raw, err := decodePreviewConfig(input)
		if err != nil {
			t.Fatal(err)
		}
		for name, fingerprint := range map[string]any{"Native": nil, "Custom": "firefox"} {
			node, _, _, err := previewNodeFromConfig(raw, name)
			if err != nil || node["client-fingerprint"] != fingerprint {
				t.Fatalf("%s 独立测速节点指纹 %v，错误 %v", name, node["client-fingerprint"], err)
			}
		}
	}
}

func TestOwnedDNSListenerBindsBothProtocolsAndConflictsKeepConnection(t *testing.T) {
	upstream, _ := revisionDNS(t, []string{"192.0.2.10", "192.0.2.20"}, []string{"2001:db8::10", "2001:db8::20"}, 0)
	port := freeFeaturePort(t)
	address := fmt.Sprintf("127.0.0.1:%d", port)
	e := previewEngine(t)
	e.settings.DNS = map[string]any{"listen": address}
	configuration := fmt.Sprintf("ipv6: true\ndns: {ipv6: true, nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", upstream)
	if systemManagedTunnelForTest() {
		// 系统托管时不会创建本地 DNS 监听。运行中错误开启监听也不能中断原连接，
		// 两种传输端口均可由其他进程绑定，内核的 DNS 解析仍可用。
		e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
		if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration}); !reply.OK {
			t.Fatal(reply.Error)
		}
		t.Cleanup(func() { e.Invoke("core.stop", "{}") })
		connection := connectSocks(t, startEcho(t), e.port)
		defer connection.Close()
		generation := e.generation
		reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"dns": map[string]any{"listen": address}}})
		if reply.OK || reply.Error == nil || reply.Error.Code != "UNSUPPORTED_DNS_LISTENER" ||
			e.generation != generation || e.dnsListener != nil || e.snapshotLocked().DNSListen != "" {
			t.Fatalf("系统托管 DNS 意外启用本地监听：%+v", reply)
		}
		tcp, err := net.Listen("tcp4", address)
		if err != nil {
			t.Fatal(err)
		}
		defer tcp.Close()
		udp, err := net.ListenPacket("udp4", address)
		if err != nil {
			t.Fatal(err)
		}
		defer udp.Close()
		assertEcho(t, connection, "after-rejected-dns-listen")
		answer, err := e.queryDNS(`{"domain":"listener.invalid","type":"A"}`)
		if err != nil || len(answer.(DNSRecord).Answers) != 2 {
			t.Fatalf("拒绝额外监听后内核 DNS 未能正常应答：%v %v", answer, err)
		}
		return
	}
	if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration}); !reply.OK {
		t.Fatal(reply.Error)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}") })
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	for _, transport := range []string{"udp", "tcp"} {
		request := new(D.Msg)
		request.SetQuestion("listener.invalid.", D.TypeA)
		answer, _, err := (&D.Client{Net: transport, Timeout: time.Second}).Exchange(request, address)
		if err != nil || len(answer.Answer) != 2 {
			t.Fatalf("DNS %s没有真实监听/应答：%v %v", transport, answer, err)
		}
	}
	if e.snapshotLocked().DNSListen != address || fmt.Sprint(desktopTunOptions(nil).DNSHijack) != "[any:53]" {
		t.Fatal("DNS监听未上报或误改TUN劫持")
	}
	samePort := e.settings
	samePort.DNS = map[string]any{"listen": fmt.Sprintf("0.0.0.0:%d", port)}
	if err := e.preflightDNSListenerLocked(samePort, configPorts(e.current)); err != nil {
		t.Fatalf("同端口改绑定地址错误抢占自己：%v", err)
	}
	if !dnsListenDisabled("127.0.0.1:00") {
		t.Fatal("端口0的数字形式错误启用随机监听")
	}
	for _, transport := range []string{"tcp", "udp"} {
		blocked := fmt.Sprintf("127.0.0.1:%d", freeFeaturePort(t))
		var close func() error
		if transport == "tcp" {
			listener, err := net.Listen("tcp", blocked)
			if err != nil {
				t.Fatal(err)
			}
			close = listener.Close
		} else {
			socket, err := net.ListenPacket("udp", blocked)
			if err != nil {
				t.Fatal(err)
			}
			close = socket.Close
		}
		e.settings.DNS = map[string]any{"listen": blocked}
		reply := featureCall(t, e, "core.start", StartOptions{Config: configuration, ConfirmReconnect: true})
		if reply.OK || reply.Error.Code != "PORT_IN_USE" || e.generation != 1 || e.snapshotLocked().DNSListen != address {
			t.Fatalf("%s冲突关闭旧核心/伪成功：%+v", transport, reply)
		}
		assertEcho(t, connection, "dns-listen-conflict-"+transport)
		close()
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration, ConfirmReconnect: true}); !reply.OK || e.snapshotLocked().DNSListen != "" {
		t.Fatalf("端口0未禁用监听：%+v", reply)
	}
}
