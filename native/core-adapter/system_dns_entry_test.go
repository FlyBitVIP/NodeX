package coreadapter

import (
	"context"
	"net/netip"
	"slices"
	"sync"
	"testing"

	"github.com/metacubex/mihomo/config"
	mdns "github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

func TestLivePhysicalDNSRefreshKeepsPoliciesAndAllAddresses(t *testing.T) {
	old, oldCalls := revisionDNS(t, []string{"192.0.2.1"}, nil, 0)
	first, _ := revisionDNS(t, []string{"192.0.2.2", "192.0.2.3"}, nil, 0)
	second, _ := revisionDNS(t, []string{"192.0.2.3", "192.0.2.4"}, nil, 0)
	fixed, _ := revisionDNS(t, []string{"192.0.2.5"}, nil, 0)
	cfg := &config.Config{DNS: &config.DNS{
		Enable: true, ProxyServerNameserver: []mdns.NameServer{{Net: "system"}},
		ProxyServerPolicy: []mdns.Policy{{Domain: "fixed.example", NameServers: []mdns.NameServer{{Addr: fixed}}}},
	}}
	live := newLiveEntryDNS(context.Background(), cfg, nil, []string{old})
	defer live.close()
	check := func(host string, want ...string) {
		t.Helper()
		answer, err := live.exchange(context.Background(), new(D.Msg).SetQuestion(host+".", D.TypeA))
		if err != nil {
			t.Fatal(err)
		}
		ips := entryMessageAddresses(answer.msg)
		if len(ips) != len(want) {
			t.Fatalf("上游合并错误 %s %v", host, ips)
		}
		for _, address := range want {
			if !slices.Contains(ips, netip.MustParseAddr(address)) {
				t.Fatalf("未返回 %s，得到 %v", address, ips)
			}
		}
	}
	check("node.example", "192.0.2.1")
	live.update(cfg, nil, []string{first, second})
	check("node.example", "192.0.2.2", "192.0.2.3", "192.0.2.4")
	check("fixed.example", "192.0.2.5")
	if oldCalls.Load() != 1 || cfg.DNS.ProxyServerNameserver[0].Net != "system" {
		t.Fatal("旧物理上游仍然收到查询，或覆写了当前订阅 DNS")
	}
}

func TestLivePhysicalDNSConcurrentQueries(t *testing.T) {
	a, _ := revisionDNS(t, []string{"192.0.2.6"}, nil, 0)
	b, _ := revisionDNS(t, []string{"192.0.2.7"}, nil, 0)
	cfg := &config.Config{DNS: &config.DNS{Enable: true, NameServer: []mdns.NameServer{{Net: "system"}}}}
	live := newLiveEntryDNS(context.Background(), cfg, nil, []string{a})
	defer live.close()
	var wg sync.WaitGroup
	for worker := 0; worker < 16; worker++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				answer, err := live.exchange(context.Background(), new(D.Msg).SetQuestion("switch.example.", D.TypeA))
				if err != nil || len(entryMessageAddresses(answer.msg)) != 1 {
					t.Errorf("并发切换时查询失败 %v", err)
					return
				}
			}
		}()
	}
	uplinks := [][]string{{a}, {b}}
	for i := 0; i < 200; i++ {
		live.update(cfg, nil, uplinks[i%len(uplinks)])
	}
	wg.Wait()
}

func TestLivePhysicalDNSGuardsAndInvalidation(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	const old = `["192.0.2.53"]`
	if err := e.updateSystemDNS(old, true); err == nil {
		t.Fatal("不允许在停机时提交运行中的刷新")
	}
	if err := e.setSystemDNS(old); err != nil {
		t.Fatal(err)
	}
	_, err := e.previewConfig.openBatch(previewDelayOptions{}, &preparedPreviewConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer e.previewConfig.invalidateBatches()
	if err := e.setSystemDNS(old); err != nil || len(e.previewConfig.batches) != 1 {
		t.Fatal("相同地址不应中断正在进行的测速")
	}
	if err := e.setSystemDNS(`["192.0.2.54"]`); err != nil || len(e.previewConfig.batches) != 0 {
		t.Fatal("切换网络后未使旧测速批次失效")
	}
	e.state, e.current = "running", &config.Config{}
	for _, invalid := range []string{`[]`, `["198.18.0.2"]`, `["::"]`} {
		if e.updateSystemDNS(invalid, true) == nil || e.systemDNS[0] != "192.0.2.54:53" {
			t.Fatal("地址尚未就绪时覆盖了现有 DNS")
		}
	}
	if err := e.updateSystemDNS(old, true); err != nil || e.systemDNS[0] != "192.0.2.53:53" {
		t.Fatal("正在运行的 VPN 未能刷新物理 DNS")
	}
}
