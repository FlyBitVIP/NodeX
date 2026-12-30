package coreadapter

import (
	"reflect"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestPhysicalDNSKeepsScopeRejectsVpnAndOnlyChangesWhenStopped(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := e.setSystemDNS(`["not-an-ip","10.0.2.3","198.18.0.2","fe80::1","fe80::1%wlan0","10.0.2.3"]`); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(e.systemDNS, []string{"10.0.2.3:53", "udp://[fe80::1%25wlan0]:53#DIRECT"}) {
		t.Fatalf("物理DNS格式错误：%v", e.systemDNS)
	}
	before := append([]string{}, e.systemDNS...)
	for _, payload := range []string{`["198.18.0.2"]`, `["::ffff:198.18.0.2"]`, `["fdfe:dcba:9876::2%wlan0"]`, `["not-an-ip"]`} {
		if e.setSystemDNS(payload) == nil {
			t.Fatalf("接受VPN或无效DNS：%s", payload)
		}
	}
	if !reflect.DeepEqual(before, e.systemDNS) {
		t.Fatal("无效物理DNS覆盖旧列表")
	}
	e.state = "running"
	if e.setSystemDNS(`["192.0.2.53"]`) == nil {
		t.Fatal("运行中改写了DNS")
	}
	e.state = "stopped"
	if err := e.setSystemDNS(`[]`); err != nil || len(e.systemDNS) != 0 {
		t.Fatal("新物理网络无DNS时未清除旧地址")
	}
}

func TestScopedPhysicalDNSWorksInCoreAndOfflinePreview(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := e.setSystemDNS(`["fe80::1%wlan0"]`); err != nil {
		t.Fatal(err)
	}
	dns := map[string]any{
		"enable":                  true,
		"default-nameserver":      []any{"system"},
		"nameserver":              []any{"system"},
		"proxy-server-nameserver": []any{"system"},
	}
	if err := overlaySystemDNS(dns, e.systemDNS); err != nil {
		t.Fatal(err)
	}
	data, err := yaml.Marshal(map[string]any{"ipv6": false, "dns": dns})
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := parseCoreConfig(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, upstream := range []struct{ address, outbound string }{
		{parsed.DNS.DefaultNameserver[0].Addr, parsed.DNS.DefaultNameserver[0].ProxyName},
		{parsed.DNS.NameServer[0].Addr, parsed.DNS.NameServer[0].ProxyName},
		{parsed.DNS.ProxyServerNameserver[0].Addr, parsed.DNS.ProxyServerNameserver[0].ProxyName},
	} {
		if upstream.address != "[fe80::1%wlan0]:53" || upstream.outbound != "DIRECT" {
			t.Fatalf("内核没有保留 Wi-Fi 接口或直连方式：%+v", upstream)
		}
	}
	endpoints, err := previewDNSEndpoints(dns["proxy-server-nameserver"].([]any))
	if err != nil {
		t.Fatal(err)
	}
	if want := (previewDNSEndpoint{network: "udp", address: "[fe80::1%wlan0]:53", name: "fe80::1%wlan0"}); len(endpoints) != 1 || endpoints[0] != want {
		t.Fatalf("离线解析没有恢复 Wi-Fi 接口：%+v", endpoints)
	}
}

func TestPhysicalDNSExpansionAndOfflineValidationBoundary(t *testing.T) {
	raw := map[string]any{"nameserver": []any{"system", "https://example.test/dns-query"}, "proxy-server-nameserver": []any{"system"}}
	if err := overlaySystemDNS(raw, []string{"10.0.2.3:53"}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(raw["nameserver"], []any{"10.0.2.3:53", "https://example.test/dns-query"}) {
		t.Fatalf("DNS展开改写显式地址：%v", raw)
	}
	// Apple 的缺省值是 DoH。显式声明 system，保证各端都在验证同一个边界。
	data, _, err := normalizeConfig("dns: {nameserver: [system]}\nrules: ['MATCH,DIRECT']\n", "rule", false)
	if err != nil || validateNormalized(data) != nil {
		t.Fatal("离线导入/完整语法验证应允许system占位")
	}
	if requireSystemDNS(data) == nil {
		t.Fatal("真实启动不应假装缺失的物理DNS已配置")
	}
	if requireSystemDNS([]byte("dns: {nameserver: ['https://example.test/dns-query']}")) != nil {
		t.Fatal("显式DNS被物理DNS缺失阻止")
	}
}

func TestCoreInstanceIDIsStableWithinEngineAndDifferentAcrossEngines(t *testing.T) {
	a, b := NewEngine(), NewEngine()
	if a.instanceID == "" || a.instanceID == b.instanceID {
		t.Fatal("不同核心实例没有独立身份")
	}
	if a.snapshotLocked().InstanceID != a.instanceID {
		t.Fatal("快照没有实例身份")
	}
	a.generation++
	a.state = "error"
	if a.snapshotLocked().InstanceID != a.instanceID {
		t.Fatal("生命周期操作改变实例身份")
	}
}
