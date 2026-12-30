package coreadapter

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/metacubex/mihomo/tunnel"
	D "github.com/miekg/dns"
)

func TestHotProfileSwitchKeepsListenersAndAppliesNewSelection(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	target := startEcho(t)
	old := connectSocks(t, target, e.port)
	defer old.Close()
	assertEcho(t, old, "旧订阅连接")
	startedAt, generation, listener := e.startedAt, e.generation, e.localListeners[0]
	e.SetValidator(func([]byte) error { t.Fatal("热切换不应启动独立预校验"); return nil })
	upstream, upstreamCalls := startSocksUpstream(t)
	next := fmt.Sprintf(`
proxies: [{name: New, type: socks5, server: 127.0.0.1, port: %d}]
proxy-groups: [{name: Policy, type: select, proxies: [DIRECT, New]}]
rules: ['MATCH,Policy']
`, upstream.Port)
	reply := featureCall(t, e, "core.start", StartOptions{Config: next, ProfileID: "other-profile",
		Revision: "other-revision", SwitchProfile: true, RefreshRevision: e.revision,
		HotReloadOnly: true, Selections: map[string]string{"Policy": "New"}})
	if !reply.OK || e.traffic.profile != "other-profile" || e.revision != "other-revision" ||
		e.generation != generation || e.startedAt != startedAt || e.localListeners[0] != listener {
		t.Fatalf("切换重建了监听或未提交订阅：%+v", reply.Error)
	}
	if currentSelections()["Policy"] != "New" {
		t.Fatal("未应用目标订阅的保存选择")
	}
	assertEcho(t, old, "热切换保留旧连接")
	nextConn := connectSocks(t, target, e.port)
	defer nextConn.Close()
	assertEcho(t, nextConn, "新流量使用新订阅")
	if upstreamCalls.Load() != 1 {
		t.Fatalf("新连接未通过新节点：%d", upstreamCalls.Load())
	}
}

func TestHotProfileSwitchRollsBackFailedProviderAndRejectsPortChange(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	target := startEcho(t)
	old := connectSocks(t, target, e.port)
	defer old.Close()
	assertEcho(t, old, "候选加载前")
	oldConfig, listener := e.current, e.localListeners[0]
	brokenProvider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer brokenProvider.Close()
	next := fmt.Sprintf(`
rule-providers:
  broken: {type: http, url: '%s', interval: 0, behavior: domain}
rules: ['RULE-SET,broken,REJECT', 'MATCH,REJECT']
`, brokenProvider.URL)
	options := StartOptions{Config: next, ProfileID: "candidate", Revision: "candidate",
		SwitchProfile: true, HotReloadOnly: true, RefreshRevision: "feature"}
	if reply := featureCall(t, e, "core.start", options); reply.OK || reply.Error.Code != "RELOAD_FAILED" {
		t.Fatalf("未报告 provider 加载失败：%+v", reply)
	}
	if e.current != oldConfig || e.localListeners[0] != listener || tunnel.Status() != tunnel.Running || e.revision != "feature" {
		t.Fatal("provider 失败未恢复原运行配置和监听")
	}
	assertEcho(t, old, "候选失败后旧连接未断开")
	recovered := connectSocks(t, target, e.port)
	defer recovered.Close()
	assertEcho(t, recovered, "候选失败后新连接仍走旧配置")
	port := freeFeaturePort(t)
	options.Config, options.Port = e.sourceConfig, &port
	if reply := featureCall(t, e, "core.start", options); reply.OK || reply.Error.Code != "HOT_RELOAD_UNAVAILABLE" {
		t.Fatalf("纯热切换不应重绑端口：%+v", reply)
	}
	options.Config = "rules: ['MATCH,missing-proxy']\n"
	if reply := featureCall(t, e, "core.start", options); reply.OK || reply.Error.Code != "INVALID_CONFIG" {
		t.Fatalf("重绑前应先拒绝无效候选：%+v", reply)
	}
	options.Port, options.RefreshRevision = nil, "stale-revision"
	if reply := featureCall(t, e, "core.start", options); reply.OK || reply.Error.Code != "PROFILE_CHANGED" {
		t.Fatalf("过期订阅请求覆盖了活动配置：%+v", reply)
	}
	assertEcho(t, old, "过期请求未断开")
}

func TestHotProfileSwitchRetainsDNSListenerWithNewUpstream(t *testing.T) {
	upstream, _ := revisionDNS(t, []string{"192.0.2.35"}, nil, 0)
	other, _ := revisionDNS(t, []string{"192.0.2.36"}, nil, 0)
	configuration := func(server string) string {
		return fmt.Sprintf("dns: {nameserver: ['%s']}\nrules: ['MATCH,DIRECT']", server)
	}
	e := previewEngine(t)
	address := fmt.Sprintf("127.0.0.1:%d", freeFeaturePort(t))
	if systemManagedTunnelForTest() {
		address = "127.0.0.1:0"
	}
	e.settings.DNS = map[string]any{"listen": address}
	if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration(upstream)}); !reply.OK {
		t.Fatal(reply.Error)
	}
	t.Cleanup(func() { e.Invoke("core.stop", "{}") })
	listener := e.dnsListener
	generation := e.generation
	checkDNS := func(want string) {
		t.Helper()
		if systemManagedTunnelForTest() {
			// PacketFlow 由系统持有，热切换后在同一个内核实例上查询同一域名，
			// 确认新上游生效且本地 DNS 监听保持关闭。
			result, err := e.queryDNS(`{"domain":"hot-reload.example","type":"A"}`)
			if err != nil {
				t.Fatal(err)
			}
			answers := result.(DNSRecord).Answers
			if len(answers) != 1 || answers[0] != want || e.dnsListener != nil || e.generation != generation {
				t.Fatalf("托管 DNS 热切换异常：应答 %v，期望 %s，内核代次 %d", answers, want, e.generation)
			}
			return
		}
		for _, transport := range []string{"udp", "tcp"} {
			request := new(D.Msg).SetQuestion("hot-reload.example.", D.TypeA)
			answer, _, err := (&D.Client{Net: transport, Timeout: time.Second}).Exchange(request, address)
			if err != nil || len(answer.Answer) != 1 || answer.Answer[0].(*D.A).A.String() != want {
				t.Fatalf("%s 的 DNS 未使用预期上游：%v %v", transport, answer, err)
			}
		}
	}
	checkDNS("192.0.2.35")
	if reply := featureCall(t, e, "core.start", StartOptions{Config: configuration(other),
		SwitchProfile: true, ConfirmReconnect: true, Revision: "changed-dns"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if e.dnsListener != listener {
		t.Fatal("热切换重建了 DNS 监听")
	}
	checkDNS("192.0.2.36")
}
