package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// 用本地、独立计数的 DNS 应答器验证实际发包路径，不能依靠公网 DNS 的偶然结果。
func TestSystemDNSUnavailableKeepsRouting(t *testing.T) {
	main, mainCalls := revisionDNS(t, []string{"192.0.2.1"}, nil, 0)
	other, otherCalls := revisionDNS(t, []string{"192.0.2.2"}, nil, 0)
	system := mdns.NameServer{Net: "system"}
	mdns.NodexSetSystemDNS(nil, "未取得物理网络 DNS")
	t.Cleanup(func() { mdns.NodexSetSystemDNS(nil, "尚未读取系统 DNS") })
	query := func(cfg mdns.Config, want string) {
		t.Helper()
		r := mdns.NewResolver(cfg)
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		msg, err := r.ExchangeContext(ctx, new(D.Msg).SetQuestion("office.test.", D.TypeA))
		if want == "" {
			if err == nil || !strings.Contains(err.Error(), "未取得物理网络 DNS") || strings.Contains(err.Error(), "resolv.conf") {
				t.Fatalf("缺少具体的系统 DNS 失败原因 %v", err)
			}
		} else if err != nil || !slices.Contains(entryMessageAddresses(msg), netip.MustParseAddr(want)) {
			t.Fatalf("期望 %s，实际 %v %v", want, msg, err)
		}
	}
	cfg := mdns.Config{Main: []mdns.NameServer{system, {Addr: main}}, Fallback: []mdns.NameServer{{Addr: other}}, FallbackLazyQuery: true}
	query(cfg, "192.0.2.1")
	cfg.Main = []mdns.NameServer{system}
	query(cfg, "192.0.2.2")
	cfg.Main = []mdns.NameServer{{Addr: main}}
	cfg.Policy = []mdns.Policy{{Domain: "office.test", NameServers: []mdns.NameServer{system}}}
	query(cfg, "")
	if mainCalls.Load() != 1 || otherCalls.Load() != 1 {
		t.Fatalf("专用策略泄漏到其他上游 %d/%d", mainCalls.Load(), otherCalls.Load())
	}
}

func TestSystemDNSRefreshReplacesCachedAnswer(t *testing.T) {
	first, _ := revisionDNS(t, []string{"192.0.2.1"}, nil, 0)
	second, _ := revisionDNS(t, []string{"192.0.2.2"}, nil, 0)
	r := mdns.NewResolver(mdns.Config{Main: []mdns.NameServer{{Net: "system"}}})
	t.Cleanup(func() { mdns.NodexSetSystemDNS(nil, "尚未读取系统 DNS") })
	for index, addr := range []string{first, second} {
		mdns.NodexSetSystemDNS([]mdns.NameServer{{Addr: addr}}, "")
		answer, err := r.ExchangeContext(context.Background(), new(D.Msg).SetQuestion("switch.test.", D.TypeA))
		if err != nil || !slices.Contains(entryMessageAddresses(answer), netip.AddrFrom4([4]byte{192, 0, 2, byte(index + 1)})) {
			t.Fatalf("切网后返回旧地址 %v %v", answer, err)
		}
	}
}

func TestSystemDNSLateAnswerCannotJoinOrPolluteNewNetwork(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	notify := sync.OnceFunc(func() { close(started) })
	first := previewDNSFixture(t, "udp", func(w D.ResponseWriter, m *D.Msg) {
		notify()
		<-release
		previewDNSAnswer(w, m)
	})
	releaseFirst := sync.OnceFunc(func() { close(release) })
	defer releaseFirst()
	second, calls := revisionDNS(t, []string{"192.0.2.2"}, nil, 0)
	r := mdns.NewResolver(mdns.Config{Main: []mdns.NameServer{{Net: "system"}}})
	t.Cleanup(func() { mdns.NodexSetSystemDNS(nil, "尚未读取系统 DNS") })
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	ask := func() ([]netip.Addr, error) { return r.LookupIPv4(ctx, "late.test") }
	mdns.NodexSetSystemDNS([]mdns.NameServer{{Addr: first}}, "")
	finished := make(chan error, 1)
	go func() { _, err := ask(); finished <- err }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("第一台上游未收到请求")
	}
	mdns.NodexSetSystemDNS([]mdns.NameServer{{Addr: second}}, "")
	for attempt := 0; attempt < 2; attempt++ {
		ips, err := ask()
		if err != nil || len(ips) != 1 || ips[0].String() != "192.0.2.2" {
			t.Fatalf("新网络复用了旧请求 %v %v", ips, err)
		}
		if attempt == 0 {
			releaseFirst()
			if err := <-finished; err != nil {
				t.Fatal(err)
			}
		}
	}
	if calls.Load() != 1 {
		t.Fatal("新网络应答未命中独立缓存")
	}
}

func TestSystemDNSManualAndNodeEntryShareSnapshot(t *testing.T) {
	a, _ := revisionDNS(t, []string{"192.0.2.1", "192.0.2.2"}, nil, 0)
	b, _ := revisionDNS(t, []string{"192.0.2.3"}, nil, 0)
	ordinary, mainCalls := revisionDNS(t, []string{"192.0.2.4"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: [system]}\nproxies: [{name: Office, type: socks5, server: entry.test, port: 8443}]\nrules: ['MATCH,DIRECT']\n", ordinary))
	e.mu.Lock()
	e.stopDNSWatcherLocked() // 用本地可计数的上游模拟换网，不依赖开发机 DNS。
	hash, generation := e.configHash, e.generation
	e.replaceSystemDNSLocked([]string{a, b}, "", true)
	e.mu.Unlock()
	check := func(host string, want ...string) {
		t.Helper()
		result, err := e.queryDNS(fmt.Sprintf(`{"domain":%q,"type":"A"}`, host))
		if err != nil {
			t.Fatal(err)
		}
		record := result.(DNSRecord)
		slices.Sort(record.Answers)
		if !slices.Equal(record.Answers, want) {
			t.Fatalf("%s 应答不一致 %+v", host, record)
		}
	}
	check("entry.test", "192.0.2.1", "192.0.2.2", "192.0.2.3")
	check("normal.test", "192.0.2.4")
	e.mu.Lock()
	e.replaceSystemDNSLocked([]string{b}, "", true)
	e.mu.Unlock()
	check("entry.test", "192.0.2.3")
	if e.configHash != hash || e.generation != generation || mainCalls.Load() != 1 {
		t.Fatal("换网改动了订阅、内核或分流")
	}
}

func TestSystemDNSAllGroupsKeepExplicitOptions(t *testing.T) {
	system := mdns.NameServer{Net: "system", Params: map[string]string{"disable-ipv6": "true"}}
	explicit := mdns.NameServer{Net: "https", Addr: "https://resolver.invalid/dns-query", ProxyName: "proxy-test", PreferH3: true}
	group := []mdns.NameServer{system, explicit}
	policy := []mdns.Policy{{Domain: "+.local", NameServers: group}}
	input := &config.DNS{NameServer: group, DefaultNameserver: group, Fallback: group, DirectNameServer: group,
		ProxyServerNameserver: group, NameServerPolicy: policy, ProxyServerPolicy: policy, DirectFollowPolicy: true, FallbackLazyQuery: true}
	resolved := expandPhysicalDNS(input, physicalNameservers([]string{"192.0.2.53:53", "udp://[fe80::1%25en0]:53#DIRECT"}))
	for i, servers := range [][]mdns.NameServer{resolved.NameServer, resolved.DefaultNameserver, resolved.DirectNameServer,
		resolved.ProxyServerNameserver, resolved.Fallback, resolved.NameServerPolicy[0].NameServers, resolved.ProxyServerPolicy[0].NameServers} {
		if len(servers) != 3 || servers[0].Addr != "192.0.2.53:53" || servers[1].Addr != "[fe80::1%en0]:53" || servers[1].ProxyName != "DIRECT" ||
			servers[0].Params["disable-ipv6"] != "true" || !servers[2].Equal(explicit) {
			t.Fatalf("组 %d 覆写了显式参数 %+v", i, servers)
		}
	}
	if input.NameServerPolicy[0].NameServers[0].Net != "system" || !resolved.DirectFollowPolicy || !resolved.FallbackLazyQuery {
		t.Fatal("原订阅或 DNS 分流设置发生变化")
	}
}

func TestSystemDNSApplicationDoesNotBlockIndependentGroups(t *testing.T) {
	for _, raw := range []string{
		"nameserver: [system, 192.0.2.53]",
		"nameserver: [system], fallback: [192.0.2.53]",
		"nameserver: [192.0.2.53], direct-nameserver: [system], nameserver-policy: {'+.office': system}",
		"nameserver: [192.0.2.53], proxy-server-nameserver: [system], default-nameserver: [system]",
	} {
		if err := requireSystemDNS([]byte("dns: {" + raw + "}")); err != nil {
			t.Fatalf("独立上游被阻断 %v", err)
		}
	}
}

func TestSystemDNSNetworkBackoffAndIdentity(t *testing.T) {
	now := time.Now()
	var s physicalDNSState
	for _, seconds := range []int{1, 2, 4, 8, 8} {
		s.schedule(now, false)
		if s.next.Sub(now) != time.Duration(seconds)*time.Second {
			t.Fatal("失败间隔异常")
		}
	}
	s.schedule(now, true)
	s.schedule(now, false)
	if s.next.Sub(now) != time.Second {
		t.Fatal("正常后没有重置失败间隔")
	}
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	for i, payload := range []string{
		`{"link":"1","addresses":["192.0.2.1"]}`,
		`{"link":"1","addresses":["192.0.2.1"]}`,
		`{"link":"2","addresses":["192.0.2.1"]}`,
		`{"link":"offline","addresses":[]}`,
	} {
		if err := e.setSystemDNS(payload); err != nil {
			t.Fatal(err)
		}
		if e.networkDNS.revision != []uint64{1, 1, 2, 3}[i] {
			t.Fatal("网络代次没有正确更新")
		}
	}
	if len(e.systemDNS) != 0 {
		t.Fatal("断网后仍持有旧上游")
	}
}

func TestSystemDNSRejectOwnListenerOnly(t *testing.T) {
	all := []string{"198.18.0.1", "::ffff:198.18.0.2", "fdfe:dcba:9876::2%en0", "127.0.0.1", "127.0.0.53", "192.0.2.53"}
	if values := normalizePhysicalDNS(all, "127.0.0.1:53"); !slices.Equal(values, []string{"127.0.0.53:53", "192.0.2.53:53"}) {
		t.Fatal(values)
	}
	if values := normalizePhysicalDNS(all, "0.0.0.0:1053"); len(values) != 3 {
		t.Fatal(values)
	}
	if values := normalizePhysicalDNS(all, "0.0.0.0:53"); !slices.Equal(values, []string{"192.0.2.53:53"}) {
		t.Fatal(values)
	}
}

func TestSystemDNSFailureDetailsAndRedaction(t *testing.T) {
	server := previewDNSFixture(t, "udp", func(w D.ResponseWriter, request *D.Msg) { _ = w.WriteMsg(new(D.Msg).SetRcode(request, D.RcodeRefused)) })
	mdns.NodexSetSystemDNS(nil, "物理网络没有 DNS")
	t.Cleanup(func() { mdns.NodexSetSystemDNS(nil, "尚未读取系统 DNS") })
	r := mdns.NewResolver(mdns.Config{Main: []mdns.NameServer{{Net: "system"}, {Addr: server}}})
	_, err := r.ExchangeContext(t.Context(), new(D.Msg).SetQuestion("failed.test.", D.TypeA))
	record := dnsRecord(dnsObservation{Start: time.Now(), Err: err})
	for _, part := range []string{"system", "物理网络没有 DNS", server, "REFUSED"} {
		if !strings.Contains(record.Error, part) {
			t.Fatalf("未记录 %s，实际为 %s", part, record.Error)
		}
	}
	const endpoint = "https://user:password@example.org/private/key?token=secret"
	message := mdns.NodexDNSError(endpoint, &url.Error{Op: "Post", URL: endpoint, Err: errors.New("timeout")}).Error()
	if message != "https://example.org: timeout" {
		t.Fatalf("错误中泄漏了认证内容 %q", message)
	}
}

func TestSystemDNSPreviewPoliciesAndFallback(t *testing.T) {
	primary, mainCalls := revisionDNS(t, []string{"192.0.2.1"}, nil, 0)
	special, policyCalls := revisionDNS(t, []string{"192.0.2.2"}, nil, 0)
	other, backupCalls := revisionDNS(t, []string{"192.0.2.3"}, nil, 0)
	dns := map[string]any{
		"nameserver":        []any{"dhcp://system", primary},
		"nameserver-policy": map[string]any{"+.private.test": special, "deny.test": "system://"},
		"fallback":          []any{other}, "fallback-lazy-query": true,
		"fallback-filter": map[string]any{"geoip": false, "domain": []any{"only.test"}},
	}
	check := func(host, want string) {
		t.Helper()
		lookup, err := previewDNSLookup(map[string]any{"dns": dns})
		if err != nil {
			t.Fatal(err)
		}
		answer, err := lookup(t.Context(), "ip4", host)
		if want == "" {
			if err == nil || !strings.Contains(err.Error(), "system") {
				t.Fatal("专用 DNS 失败后被绕过", err)
			}
		} else if err != nil || len(answer) != 1 || answer[0].String() != want {
			t.Fatalf("%s 返回 %v, %v", host, answer, err)
		}
	}
	check("deny.test", "")
	check("a.private.test", "192.0.2.2")
	check("only.test", "192.0.2.3")
	check("ordinary.test", "192.0.2.1")
	dns["fallback-filter"] = map[string]any{"geoip": false, "ipcidr": []any{"192.0.2.0/24"}}
	check("filtered.test", "192.0.2.3")
	dns["nameserver"] = []any{"system"}
	check("missing.test", "192.0.2.3")
	delete(dns, "fallback-filter")
	check("missing-default-filter.test", "192.0.2.3")
	dns["proxy-server-nameserver"] = []any{primary}
	dns["proxy-server-nameserver-policy"] = map[string]any{"entry.test": []any{"system", special}}
	check("entry.test", "192.0.2.2")
	if mainCalls.Load() != 2 || policyCalls.Load() != 2 || backupCalls.Load() != 4 {
		t.Fatalf("发生意外查询 %d/%d/%d", mainCalls.Load(), policyCalls.Load(), backupCalls.Load())
	}
}
