package coreadapter

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

func TestOverridesRejectUnknownAndUnsafeWithoutChangingRuntime(t *testing.T) {
	bad := []map[string]any{
		{"proxies": []any{}}, {"proxy-groups": nil}, {"rules": []any{}}, {"proxy-providers": map[string]any{}},
		{"external-controller": "0.0.0.0:9090", "secret": strings.Repeat("s", 24)},
		{"external-controller": "127.0.0.1:9090"},
		{"external-controller": "127.0.0.1:0", "secret": strings.Repeat("s", 24)},
		{"external-controller-unix": "/tmp/test"}, {"ntp": map[string]any{"write-to-system": true}},
		{"sniffer": map[string]any{"enable": true, "sniff": map[string]any{"TLS": map[string]any{"ports": []string{"99999"}}}}},
		{"experimental": map[string]any{"quic-go-disable-gso": "true"}},
	}
	for _, value := range bad {
		if _, err := cleanCoreOverrides(value); err == nil {
			t.Fatalf("无效覆写被接受：%v", value)
		}
	}
	cleaned, err := cleanCoreOverrides(map[string]any{"keep-alive-idle": 0, "etag-support": false, "hosts": map[string]any{}})
	if err != nil || len(cleaned) != 2 || cleaned["keep-alive-idle"] != float64(0) || cleaned["etag-support"] != false {
		t.Fatalf("空继承/false/0错误：%v %v", cleaned, err)
	}
}

func TestOverridesAreWholeFieldsAndPendingUntilExplicitApply(t *testing.T) {
	config := "hosts: {old.invalid: 192.0.2.1}\nkeep-alive-idle: 600\nrules: ['MATCH,DIRECT']\n"
	e := featureEngine(t, config)
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	override := map[string]any{"keep-alive-idle": 0, "disable-keep-alive": false, "hosts": map[string]any{"new.invalid": "192.0.2.2"}}
	reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"overrides": override}})
	if !reply.OK || e.generation != 1 || !e.settingsReconnectLocked() {
		t.Fatalf("保存提前应用或未标记待重连：%+v", reply)
	}
	assertEcho(t, connection, "after-override-save")
	normalized, _, err := e.normalizeSettings(config, e.mode, e.allowLAN, e.port, e.settings)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	yaml.Unmarshal(normalized, &raw)
	hosts := raw["hosts"].(map[string]any)
	if len(hosts) != 1 || hosts["new.invalid"] != "192.0.2.2" || raw["keep-alive-idle"] != 0 {
		t.Fatalf("整项替换/0丢失：%v", raw)
	}
	reply = featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "feature", ConfirmReconnect: true})
	if !reply.OK || e.generation != 2 || e.settingsReconnectLocked() || e.current.General.KeepAliveIdle != 0 {
		t.Fatalf("明确重连未应用：%+v", reply)
	}
}

func TestNodeDiagnosisUsesRealProtocolWithoutChangingHistoryOrLiveConnections(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer target.Close()
	config := fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']\n", upstream.Port)
	e := featureEngine(t, config)
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	proxy := allProxies()["A"]
	historyBefore := len(proxy.DelayHistory())
	acceptedBefore := accepted.Load()
	reply := featureCall(t, e, "core.nodeDiagnosis", map[string]any{"name": "A", "url": target.URL, "timeout": 2000, "expectedRevision": "feature"})
	if !reply.OK {
		t.Fatal(reply.Error)
	}
	data, _ := json.Marshal(reply.Data)
	var result NodeDiagnosis
	json.Unmarshal(data, &result)
	if result.Status != "success" || result.Delay == nil || len(result.Steps) != 5 || result.Steps[4].StatusCode != 204 || result.Steps[1].ActualAddress != upstream.String() {
		t.Fatalf("真实协议诊断失败：%s", data)
	}
	if result.Steps[2].Status != "not_observable" {
		t.Fatal("未知SOCKS TLS选项被冒充已握手")
	}
	if accepted.Load() <= acceptedBefore || len(proxy.DelayHistory()) != historyBefore || e.generation != 1 {
		t.Fatal("未经过真实上游或改写节点健康历史/代次")
	}
	assertEcho(t, connection, "after-real-diagnosis")
	tlsTarget := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer tlsTarget.Close()
	result = diagnoseProxy(context.Background(), proxy, tlsTarget.URL)
	if result.Status != "error" || result.Steps[4].Status != "error" || result.Steps[2].Status != "not_observable" {
		t.Fatalf("目标站点TLS失败误归节点TLS：%+v", result)
	}
	assertEcho(t, connection, "after-failed-diagnosis")
}

func TestNodeDiagnosisFailureClassificationAndEntryAddressEvidence(t *testing.T) {
	result := NodeDiagnosis{Steps: make([]DiagnosisStep, 5)}
	classifyNodeDialFailure(&result, x509.HostnameError{Certificate: &x509.Certificate{DNSNames: []string{"example.invalid"}}, Host: "different.invalid"}, 1)
	if result.Steps[2].Status != "error" || result.Steps[1].Status != "proven_by_request" {
		t.Fatal(result)
	}
	result = NodeDiagnosis{Steps: make([]DiagnosisStep, 5)}
	classifyNodeDialFailure(&result, fmt.Errorf("authentication failed"), 1)
	if result.Steps[3].Status != "error" {
		t.Fatal(result)
	}
	if actualEntryAddress(&net.TCPAddr{IP: net.ParseIP("192.0.2.2"), Port: 443}, []netip.Addr{netip.MustParseAddr("192.0.2.1")}, "443") != "" {
		t.Fatal("把目标地址冒充实际入口")
	}
}

func TestEgressUsesNodeAndCacheInvalidatesOnSelectionAndMode(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "{\"ip\":\"8.8.4.4\"}") }))
	defer target.Close()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A,DIRECT]}]\nrules: ['MATCH,Pick']\n", upstream.Port))
	before := accepted.Load()
	result := lookupEgress(context.Background(), nil, EgressResult{Mode: "rule", Kind: "proxy"}, target.URL)
	if result.Status != "ok" || result.IP != "8.8.4.4" || accepted.Load() <= before {
		t.Fatalf("出口未经过实际节点：%+v", result)
	}
	key := e.egressKeyLocked("Pick")
	e.egressCache = map[string]egressCacheEntry{key: {result: result, checked: time.Now()}}
	cached := featureCall(t, e, "core.egress", map[string]any{"group": "Pick"})
	if !cached.OK || cached.Data.(map[string]any)["cached"] != true || accepted.Load() != before+1 {
		t.Fatalf("缓存仍联网：%+v", cached)
	}
	featureCall(t, e, "core.select", map[string]any{"group": "Pick", "name": "DIRECT"})
	if e.egressKeyLocked("Pick") == key {
		t.Fatal("选择变更未让缓存失效")
	}
	key = e.egressKeyLocked("Pick")
	featureCall(t, e, "core.mode", map[string]any{"mode": "direct"})
	if e.egressKeyLocked("Pick") == key {
		t.Fatal("模式变更未让缓存失效")
	}
}

func TestDNSCategoryAndClearAreEvidenceBased(t *testing.T) {
	e := NewEngine()
	e.Initialize(t.TempDir())
	for _, row := range []DNSRecord{{Initiator: dnsInitiatorProxy}, {Initiator: dnsInitiatorDirect}, {Initiator: dnsInitiatorApp}, {Initiator: dnsInitiatorProxy, Cached: true}} {
		e.appendDNSRecord(row)
	}
	if len(e.filteredDNSRecords("node")) != 2 || len(e.filteredDNSRecords("direct")) != 1 || len(e.filteredDNSRecords("cache")) != 1 || len(e.filteredDNSRecords("proxy")) != 0 || len(e.filteredDNSRecords("other")) != 1 {
		t.Fatal(e.dnsRecordsCopy())
	}
	if reply := featureCall(t, e, "dns.clear", map[string]string{"category": "node"}); !reply.OK || len(e.dnsRecordsCopy()) != 2 {
		t.Fatal(reply)
	}
	e.appendLog("error", "test")
	if reply := featureCall(t, e, "logs.clear", nil); !reply.OK || e.logs.ordered.Len() != 0 {
		t.Fatal(reply)
	}
	if reply := featureCall(t, e, "dns.clear", map[string]string{"category": "invented"}); reply.OK {
		t.Fatal("无效分类清除了记录")
	}
}
