package coreadapter

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStoppedSubscriptionChainUsesEveryHopAndNeverBypassesEntry(t *testing.T) {
	entry, exit := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	port := target.Listener.Addr().(*net.TCPAddr).Port
	config := fmt.Sprintf("proxies:\n  - {name: '住宅出口', type: socks5, server: 127.0.0.1, port: %d, dialer-proxy: '前置'}\n  - {name: '前置', type: socks5, server: 127.0.0.1, port: %d}\n", exit.port, entry.port)
	e := previewEngine(t)
	request := previewDelayOptions{Config: config, Name: "住宅出口", URL: target.URL, Timeout: 3000}
	if reply := featureCall(t, e, "core.previewDelay", request); !reply.OK {
		t.Fatal(reply.Error)
	}
	report := stoppedDiagnosis(t, e, nodeDiagnosisOptions{Config: config, Name: request.Name, URL: target.URL, Timeout: 3000, RequestID: "static-chain"})
	if report.Status != "success" || report.Name != request.Name || entry.count(exit.port) != 2 || exit.count(port) != 2 || entry.count(port) != 0 {
		t.Fatalf("测速或诊断未通过两跳：status=%s name=%s entry=%d exit=%d", report.Status, report.Name, entry.count(exit.port), exit.count(port))
	}
	for _, dependency := range []string{"住宅出口", "不存在的前置"} {
		request.Config = strings.Replace(config, "dialer-proxy: '前置'", "dialer-proxy: '"+dependency+"'", 1)
		if reply := featureCall(t, e, "core.previewDelay", request); reply.OK {
			t.Fatalf("失效的前置代理 %q 被绕过", dependency)
		}
	}
	if exit.count(port) != 2 {
		t.Fatal("缺失或循环的前置代理导致出口被直接访问")
	}
}

func TestSnapshotReportsProxyChainProtocols(t *testing.T) {
	engine := featureEngine(t, `proxies:
  - {name: EntrySocks, type: socks5, server: 127.0.0.1, port: 9}
  - {name: DirectChain, type: http, server: 127.0.0.1, port: 9, dialer-proxy: EntrySocks}
  - {name: BalancedChain, type: socks5, server: 127.0.0.1, port: 9, dialer-proxy: BalancedEntry}
proxy-providers:
  entry:
    type: inline
    payload:
      - {name: EntryHTTP, type: http, server: 127.0.0.1, port: 9}
  exit:
    type: inline
    override: {dialer-proxy: GroupEntry}
    payload:
      - {name: ProviderChain, type: socks5, server: 127.0.0.1, port: 9}
proxy-groups:
  - {name: ProviderEntry, type: select, proxies: [EntrySocks], use: [entry]}
  - {name: GroupEntry, type: select, proxies: [ProviderEntry]}
  - {name: BalancedEntry, type: load-balance, proxies: [EntrySocks], use: [entry], url: 'http://127.0.0.1:9'}
rules: ['MATCH,DIRECT']
`)
	assertProtocols := func(groupEntryProtocol string) {
		t.Helper()
		var reply struct {
			OK   bool
			Data Snapshot
		}
		if err := json.Unmarshal([]byte(engine.Invoke("core.snapshot", "{}")), &reply); err != nil || !reply.OK {
			t.Fatalf("读取内核快照失败：%v", err)
		}
		nodes := make(map[string]ProxyNode, len(reply.Data.Nodes))
		for _, node := range reply.Data.Nodes {
			nodes[node.Name] = node
		}
		for _, expected := range []struct{ name, exit, dialer, entry string }{
			{"EntrySocks", "Socks5", "", ""},
			{"DirectChain", "Http", "EntrySocks", "Socks5"},
			{"BalancedChain", "Socks5", "BalancedEntry", "LoadBalance"},
			{"ProviderChain", "Socks5", "GroupEntry", groupEntryProtocol},
		} {
			if node := nodes[expected.name]; node.Type != expected.exit || node.DialerProxy != expected.dialer || node.DialerProtocol != expected.entry {
				t.Fatalf("节点 %s 的入口或出口协议错误：%+v", expected.name, node)
			}
		}
	}
	assertProtocols("Socks5")
	if reply := featureCall(t, engine, "core.select", map[string]string{"group": "ProviderEntry", "name": "EntryHTTP"}); !reply.OK {
		t.Fatalf("切换入口组成员失败：%+v", reply.Error)
	}
	assertProtocols("Http")
}

func TestProxyChainRoutesThroughBothMihomoHops(t *testing.T) {
	entry := startGlobalSocksFixture(t)
	backup := startGlobalSocksFixture(t)
	exit := startGlobalSocksFixture(t)
	target := startEcho(t)

	// 采用客户端编译器输出的结构。原入口组可动态切换，原自动集合只看到原节点和原集合。
	configuration := fmt.Sprintf(`proxies:
  - {name: Entry, type: socks5, server: 127.0.0.1, port: %d}
  - {name: Backup, type: socks5, server: 127.0.0.1, port: %d}
  - {name: Exit, type: socks5, server: 127.0.0.1, port: %d}
proxy-providers:
  Existing:
    type: inline
    payload: [{name: ExistingNode, type: socks5, server: 127.0.0.1, port: %d}]
  nodex-chain-test:
    type: inline
    payload:
      - name: nodex-chain-test-exit
        type: socks5
        server: 127.0.0.1
        port: %d
        dialer-proxy: EntryPolicy
proxy-groups:
  - {name: EntryPolicy, type: select, proxies: [Entry, Backup]}
  - {name: Everything, type: select, include-all: false, include-all-proxies: true, include-all-providers: false, use: [Existing]}
  - {name: Chain, type: select, use: [nodex-chain-test]}
rules:
  - 'DST-PORT,%d,Chain'
  - 'MATCH,DIRECT'
`, entry.port, backup.port, exit.port, entry.port, exit.port, target.Port)
	engine := featureEngine(t, configuration)
	all := allProxies()
	if got := snapshotProxyGroup("Everything", all["Everything"]).All; !reflect.DeepEqual(got, []string{"Entry", "Backup", "Exit", "ExistingNode"}) {
		t.Fatalf("原自动分组成员或订阅顺序被链路改变：%v", got)
	}
	if got := snapshotProxyGroup("Chain", all["Chain"]).All; !reflect.DeepEqual(got, []string{"nodex-chain-test-exit"}) {
		t.Fatalf("链式代理没有独立的出口副本：%v", got)
	}

	first := connectSocks(t, target, engine.port)
	defer first.Close()
	assertEcho(t, first, "first-chain")
	if entry.count(exit.port) != 1 || backup.count(exit.port) != 0 || exit.count(target.Port) != 1 || entry.count(target.Port) != 0 {
		t.Fatal("规则命中后没有按入口、出口、目标的顺序转发")
	}

	if reply := featureCall(t, engine, "core.select", map[string]any{"group": "EntryPolicy", "name": "Backup"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	assertModeConnectionClosed(t, first)
	second := connectSocks(t, target, engine.port)
	defer second.Close()
	assertEcho(t, second, "second-chain")
	if entry.count(exit.port) != 1 || backup.count(exit.port) != 1 || exit.count(target.Port) != 2 || backup.count(target.Port) != 0 {
		t.Fatal("重连没有通过新入口访问同一链式出口")
	}
}

func TestProxyChainSelectableAsOrdinaryNode(t *testing.T) {
	ordinary := startGlobalSocksFixture(t)
	entry := startGlobalSocksFixture(t)
	socksExit := startGlobalSocksFixture(t)
	target := startEcho(t)
	const username, password = "nodex-chain-user", "nodex-chain-secret"
	httpExit, acceptedHTTP := authenticatedChainHTTPProxy(t, target, username, password)

	// 外部订阅的前置节点以内部名称导入，链式出口作为普通 proxies 成员。
	// 路由只命中原策略组，切换链式节点既不修改规则也不改变其他成员的拨号。
	config := fmt.Sprintf(`proxies:
  - {name: 普通节点, type: socks5, server: 127.0.0.1, port: %d}
  - {name: nodex-chain-source-other-profile, type: socks5, server: 127.0.0.1, port: %d}
  - {name: 跨订阅链, type: socks5, server: 127.0.0.1, port: %d, dialer-proxy: nodex-chain-source-other-profile}
  - {name: 自定义 HTTP 链, type: http, server: 127.0.0.1, port: %d, dialer-proxy: nodex-chain-source-other-profile, username: %q, password: %q}
proxy-providers:
  Existing:
    type: inline
    payload: [{name: 普通集合节点, type: socks5, server: 127.0.0.1, port: %d}]
  nodex-chain-choices-1:
    type: inline
    payload:
      - {name: 跨订阅链, type: socks5, server: 127.0.0.1, port: %d, dialer-proxy: nodex-chain-source-other-profile}
      - {name: 自定义 HTTP 链, type: http, server: 127.0.0.1, port: %d, dialer-proxy: nodex-chain-source-other-profile, username: %q, password: %q}
proxy-groups:
  - {name: Pick, type: select, use: [Existing, nodex-chain-choices-1]}
  - {name: Auto, type: url-test, include-all: false, include-all-proxies: true, include-all-providers: false, use: [Existing], filter: '\A(?!(?:跨订阅链|自定义 HTTP 链|nodex-chain-source-other-profile)\z)[\s\S]*?(?:(?i)(普通|链|nodex))'}
  - {name: GLOBAL, type: select, proxies: [DIRECT, 普通节点, Pick, Auto, 跨订阅链, 自定义 HTTP 链]}
rules: ['MATCH,Pick']
`, ordinary.port, entry.port, socksExit.port, httpExit, username, password,
		ordinary.port, socksExit.port, httpExit, username, password)
	engine := featureEngine(t, config)
	all := allProxies()
	if got := snapshotProxyGroup("Auto", all["Auto"]).All; !reflect.DeepEqual(got, []string{"普通节点", "普通集合节点"}) {
		t.Fatalf("自动组误纳链式或辅助节点：%v", got)
	}
	if group := snapshotProxyGroup("Pick", all["Pick"]); group.Now != "普通集合节点" ||
		!reflect.DeepEqual(group.All, []string{"普通集合节点", "跨订阅链", "自定义 HTTP 链"}) {
		t.Fatalf("新增链式候选改变了原有 provider 默认节点或成员顺序：%+v", group)
	}
	selectNode := func(t *testing.T, group, name string) {
		t.Helper()
		reply := featureCall(t, engine, "core.select", map[string]string{"group": group, "name": name})
		if !reply.OK || globalGroupNow(t, group) != name {
			t.Fatalf("无法在策略组 %s 中选择链式节点 %s：%+v", group, name, reply.Error)
		}
	}
	exerciseChain := func(t *testing.T, name string) {
		t.Helper()
		connection := connectSocks(t, target, engine.port)
		defer connection.Close()
		assertEcho(t, connection, "selected-"+name)
	}

	for _, name := range []string{"跨订阅链", "自定义 HTTP 链"} {
		proxy := allProxies()[name]
		if proxy == nil || isGroup(proxy.Type()) || proxy.ProxyInfo().DialerProxy != "nodex-chain-source-other-profile" {
			t.Fatalf("%s 必须作为有明确前置代理的普通节点暴露给策略组", name)
		}
	}
	original := connectSocks(t, target, engine.port)
	defer original.Close()
	assertEcho(t, original, "ordinary-route")
	if ordinary.count(target.Port) != 1 || entry.count(target.Port) != 0 {
		t.Fatal("选择链式节点前应保留原订阅节点的路由行为")
	}
	for _, route := range []struct {
		mode, group string
	}{{"rule", "Pick"}, {"global", "GLOBAL"}} {
		t.Run(route.mode, func(t *testing.T) {
			if reply := featureCall(t, engine, "core.mode", map[string]string{"mode": route.mode}); !reply.OK {
				t.Fatalf("切换模式失败：%+v", reply.Error)
			}
			beforeEntrySOCKS, beforeExitSOCKS := entry.count(socksExit.port), socksExit.count(target.Port)
			selectNode(t, route.group, "跨订阅链")
			if route.mode == "rule" {
				assertModeConnectionClosed(t, original)
			}
			exerciseChain(t, "socks")
			if entry.count(socksExit.port) != beforeEntrySOCKS+1 || socksExit.count(target.Port) != beforeExitSOCKS+1 {
				t.Fatal("实际数据没有依次经过跨订阅 SOCKS 前置代理和 SOCKS 出口")
			}

			beforeEntryHTTP, beforeExitHTTP := entry.count(httpExit), acceptedHTTP.Load()
			selectNode(t, route.group, "自定义 HTTP 链")
			exerciseChain(t, "http")
			if entry.count(httpExit) != beforeEntryHTTP+1 || acceptedHTTP.Load() != beforeExitHTTP+1 {
				t.Fatal("自定义 HTTP 出口未收到经前置代理发出的认证请求")
			}
			if entry.count(target.Port) != 0 || ordinary.count(target.Port) != 1 {
				t.Fatal("链式节点被绕过或意外改变了普通节点的路由行为")
			}
		})
	}
}

func TestProxyChainAuthenticatedHTTPFirstHop(t *testing.T) {
	const username, password = "entry-user", "entry-secret"
	exit := startGlobalSocksFixture(t)
	entry, accepted := authenticatedChainHTTPProxy(t, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: exit.port}, username, password)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer target.Close()
	port := target.Listener.Addr().(*net.TCPAddr).Port

	// 手动入口只用于拨号，策略组仅公开完整的链。入口只允许 CONNECT 到指定 SOCKS5 出口。
	config := fmt.Sprintf(`proxies:
  - {name: nodex-chain-hop-1, type: http, server: 127.0.0.1, port: %d, username: %q, password: %q}
  - {name: Chain, type: socks5, server: 127.0.0.1, port: %d, dialer-proxy: nodex-chain-hop-1}
proxy-groups: [{name: Pick, type: select, proxies: [Chain]}]
rules: ['MATCH,Pick']
`, entry, username, password, exit.port)
	preview := previewEngine(t)
	request := previewDelayOptions{Config: config, Name: "Chain", URL: target.URL, Timeout: 3000}
	if reply := featureCall(t, preview, "core.previewDelay", request); !reply.OK || accepted.Load() != 1 || exit.count(port) != 1 {
		t.Fatalf("离线测速未依次通过 HTTP 前置和 SOCKS5 出口：%+v", reply.Error)
	}
	request.Config = strings.Replace(config, password, "invalid-password", 1)
	if reply := featureCall(t, preview, "core.previewDelay", request); reply.OK || accepted.Load() != 1 || exit.count(port) != 1 {
		t.Fatal("HTTP 前置认证失败后不应绕过入口或沿用旧凭据")
	}

	engine := featureEngine(t, config)
	echo := startEcho(t)
	conn := connectSocks(t, echo, engine.port)
	defer conn.Close()
	assertEcho(t, conn, "http-entry-socks5-exit")
	if accepted.Load() != 2 || exit.count(echo.Port) != 1 {
		t.Fatal("策略组的真实流量未依次通过 HTTP 前置和 SOCKS5 出口")
	}
	report := currentRPCDiagnosis(t, engine, "Chain", target.URL)
	if report.Status != "success" || !strings.EqualFold(report.Type, "Http -> Socks5") || accepted.Load() != 3 || exit.count(port) != 2 {
		t.Fatalf("运行时诊断未识别 HTTP 前置链路：status=%s type=%s", report.Status, report.Type)
	}
	data, err := json.Marshal(report)
	if err != nil || strings.Contains(string(data), username) || strings.Contains(string(data), password) {
		t.Fatal("链式诊断不应暴露前置代理凭据")
	}
}

// 受控代理只接受指定目标和指定凭据，因此测试通过同时证明 HTTP CONNECT 认证已生效。
func authenticatedChainHTTPProxy(t *testing.T, target *net.TCPAddr, username, password string) (int, *atomic.Int32) {
	t.Helper()
	accepted := &atomic.Int32{}
	authorization := "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != target.String() {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Header.Get("Proxy-Authorization") != authorization {
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		upstream, err := net.DialTimeout("tcp", target.String(), time.Second)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer upstream.Close()
		client, stream, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		accepted.Add(1)
		_, _ = stream.WriteString("HTTP/1.1 200 Connection established\r\n\r\n")
		if stream.Flush() != nil {
			return
		}
		go func() { _, _ = io.Copy(upstream, stream) }()
		_, _ = io.Copy(client, upstream)
	}))
	t.Cleanup(server.Close)
	return server.Listener.Addr().(*net.TCPAddr).Port, accepted
}
