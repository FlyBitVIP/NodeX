package coreadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"go.yaml.in/yaml/v3"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"
)

func TestDNSSettingsIsolatedFullValidationNeverTouchesActiveCore(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,A']\n", upstream.Port))
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	assertEcho(t, conn, "before-dns-validation")
	previousDNS := e.settings.DNS
	validated := 0
	e.SetValidator(func(data []byte) error {
		validated++
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestIsolatedValidationProcess$")
		command.Env = append(os.Environ(), "NODEX_VALIDATE_HELPER=1", "NODEX_VALIDATE_DIRECTORY="+t.TempDir())
		command.Stdin = bytes.NewReader(data)
		out, err := command.Output()
		if err != nil {
			return err
		}
		var reply Reply
		if err := json.Unmarshal(out, &reply); err != nil {
			return err
		}
		if !reply.OK {
			return reply.Error
		}
		return nil
	})
	result := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"dns": map[string]any{"respect-rules": true}}})
	if result.OK || validated != 1 || e.generation != 1 || !reflect.DeepEqual(e.settings.DNS, previousDNS) {
		t.Fatalf("完整解析未拒绝不完整respect-rules配置或扰动活动核心：%+v", result)
	}
	assertEcho(t, conn, "after-rejected-dns")
	result = featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"dns": map[string]any{"use-hosts": false}}})
	if !result.OK || validated != 2 || result.Data.(map[string]any)["validationLevel"] != "full" || e.generation != 1 {
		t.Fatalf("隔离完整校验响应有误：%+v", result)
	}
	assertEcho(t, conn, "after-valid-dns-save")
}

func TestGroupsDistinguishBuiltInGlobalAndGlobalModeActuallyRoutesThroughIt(t *testing.T) {
	a, _ := startSocksUpstream(t)
	b, countB := startSocksUpstream(t)
	proxies := fmt.Sprintf("proxies:\n  - {name: A, type: socks5, server: 127.0.0.1, port: %d}\n  - {name: B, type: socks5, server: 127.0.0.1, port: %d}\n", a.Port, b.Port)
	e := featureEngine(t, proxies+"proxy-groups: [{name: Pick, type: select, proxies: [A,B]}]\nrules: ['MATCH,Pick']\n")
	sources := map[string]string{}
	for _, group := range e.snapshotLocked().Groups {
		sources[group.Name] = group.Source
	}
	if sources["GLOBAL"] != "internal" || sources["Pick"] != "subscription" {
		t.Fatalf("策略组来源有误：%v", sources)
	}
	featureCall(t, e, "core.mode", map[string]string{"mode": "global"})
	result := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "B"})
	if !result.OK {
		t.Fatal(result.Error)
	}
	before := countB.Load()
	conn := connectSocks(t, startEcho(t), e.port)
	assertEcho(t, conn, "global-select-real")
	conn.Close()
	if countB.Load() <= before {
		t.Fatal("全局模式没有经过GLOBAL选择的节点")
	}
	e.Invoke("core.stop", "{}")
	custom := featureEngine(t, proxies+"proxy-groups: [{name: GLOBAL, type: select, proxies: [A,B]}]\nrules: ['MATCH,GLOBAL']\n")
	for _, group := range custom.snapshotLocked().Groups {
		if group.Name == "GLOBAL" && group.Source != "subscription" {
			t.Fatal("用户明确命名GLOBAL的组被误判内置")
		}
	}
}

func TestDNSNonemptyMapsAndArraysReplaceWholeSubscriptionFields(t *testing.T) {
	e := NewEngine()
	settings := defaultSettings()
	settings.DNS = map[string]any{"nameserver": []any{"127.0.0.1:5534"}, "nameserver-policy": map[string]any{"new.invalid": []any{"127.0.0.1:5535"}}, "proxy-server-nameserver-policy": map[string]any{"new-proxy.invalid": "127.0.0.1:5536"}, "fallback-filter": map[string]any{"geoip": false}}
	source := "dns:\n  nameserver: [127.0.0.1:5533]\n  nameserver-policy: {old.invalid: 127.0.0.1:5533}\n  proxy-server-nameserver-policy: {old-proxy.invalid: 127.0.0.1:5533}\n  fallback-filter: {geoip: true, geoip-code: CN, domain: [old.invalid]}\nrules: ['MATCH,DIRECT']\n"
	data, _, err := e.normalizeSettings(source, "rule", false, 7890, settings)
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	yaml.Unmarshal(data, &parsed)
	dns := parsed["dns"].(map[string]any)
	if list := dns["nameserver"].([]any); len(list) != 1 || list[0] != "127.0.0.1:5534" {
		t.Fatalf("DNS数组被追加而非替换：%v", list)
	}
	for _, key := range []string{"nameserver-policy", "proxy-server-nameserver-policy", "fallback-filter"} {
		mapping := dns[key].(map[string]any)
		if len(mapping) != 1 {
			t.Fatalf("非空映射保留了订阅旧字段：%s %v", key, mapping)
		}
	}
}
