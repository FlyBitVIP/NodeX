//go:build with_gvisor

package coreadapter

import (
	"encoding/json"
	"fmt"
	"go.yaml.in/yaml/v3"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLANSwitchRestartsCurrentRuntimeAndKeepsSelections(t *testing.T) {
	configuration := "ipv6: false\nproxy-groups: [{name: Pick, type: select, proxies: [REJECT, DIRECT]}]\nrules: ['MATCH,Pick']\n"
	e := featureEngine(t, configuration)
	port := e.port
	e.systemProxySetter = func(enabled bool, actualPort int) error {
		if !enabled || actualPort != port {
			t.Fatalf("系统代理不应改变活动端口：%t %d", enabled, actualPort)
		}
		return nil
	}
	if reply := featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if reply := featureCall(t, e, "core.select", map[string]string{"group": "Pick", "name": "DIRECT"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	if reply := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ipv6": true}}); !reply.OK {
		t.Fatal(reply.Error)
	}
	generation := e.generation
	echo := startEcho(t)
	for _, enabled := range []bool{true, true, false} {
		if e.allowLAN != enabled {
			generation++
		}
		reply := featureCall(t, e, "core.lan", map[string]bool{"enabled": enabled})
		if !reply.OK || e.state != "running" || e.allowLAN != enabled || e.current.General.AllowLan != enabled ||
			e.generation != generation || e.port != port || e.revision != "feature" || !e.systemProxy ||
			e.current.General.IPv6 || !e.settingsReconnectLocked() || currentSelections()["Pick"] != "DIRECT" {
			t.Fatalf("局域网切换未保留当前运行配置：enabled=%t generation=%d err=%+v", enabled, e.generation, reply.Error)
		}
		connection := connectSocks(t, echo, port)
		assertEcho(t, connection, "after-lan-toggle")
		connection.Close()
		// 127.0.0.2 无需使用真实网卡，仍可区分通配监听与仅绑定 127.0.0.1。
		other, err := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.2:%d", port), time.Second)
		if other != nil {
			other.Close()
		}
		if (err == nil) != enabled {
			t.Fatalf("实际监听范围与开关不符：enabled=%t err=%v", enabled, err)
		}
	}
	featureCall(t, e, "core.stop", nil)
	if reply := featureCall(t, e, "core.lan", map[string]bool{"enabled": true}); !reply.OK || e.state != "stopped" || !e.allowLAN || e.generation != generation {
		t.Fatal("已断开时切换局域网不应自行启动")
	}
}

func TestLANSwitchFailedActivationRestoresLoopback(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	port := e.port
	// 新监听已成功创建，随后模拟恢复系统代理失败；测试不改宿主机的系统代理。
	e.systemProxySetter = func(enabled bool, actual int) error {
		if e.allowLAN {
			return fmt.Errorf("系统代理恢复测试")
		}
		return nil
	}
	if reply := featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": true}); !reply.OK {
		t.Fatal(reply.Error)
	}
	reply := featureCall(t, e, "core.lan", map[string]bool{"enabled": true})
	if reply.OK || reply.Error.Code != "RELOAD_FAILED" || !e.systemProxy || e.allowLAN || e.state != "running" || e.port != port || e.current.General.AllowLan {
		t.Fatalf("切换失败后没有恢复原运行配置：%+v", reply)
	}
	connection := connectSocks(t, startEcho(t), port)
	defer connection.Close()
	assertEcho(t, connection, "loopback-restored")
}

func TestPortsStageConflictAndRealSeparateHTTPAndSocks(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	configuration := fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,A']\n", upstream.Port)
	e := featureEngine(t, configuration)
	oldPort := e.port
	oldConn := connectSocks(t, startEcho(t), oldPort)
	defer oldConn.Close()
	assertEcho(t, oldConn, "before-port-save")
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	busy := occupied.Addr().(*net.TCPAddr).Port
	result := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ports": map[string]any{"mixed": 0, "http": busy}}})
	if !result.OK || e.generation != 1 || e.port != oldPort || !e.settingsReconnectLocked() {
		t.Fatalf("保存端口提前变更服务：%+v", result)
	}
	assertEcho(t, oldConn, "after-port-save")
	result = featureCall(t, e, "core.start", StartOptions{Config: configuration, Revision: "ports", ConfirmReconnect: true})
	if result.OK || result.Error.Code != "PORT_IN_USE" || e.generation != 1 || e.port != oldPort {
		t.Fatalf("冲突端口没有在停旧之前拒绝：%+v", result)
	}
	assertEcho(t, oldConn, "after-port-conflict")
	httpPort, socksPort := freeFeaturePort(t), freeFeaturePort(t)
	for httpPort == socksPort {
		socksPort = freeFeaturePort(t)
	}
	result = featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ports": map[string]any{"mixed": 0, "http": httpPort, "socks": socksPort}}})
	if !result.OK {
		t.Fatal(result.Error)
	}
	result = featureCall(t, e, "core.start", StartOptions{Config: configuration, Revision: "ports", ConfirmReconnect: true})
	if !result.OK || e.port != 0 || configPorts(e.current).HTTP != httpPort || configPorts(e.current).Socks != socksPort {
		t.Fatalf("监听配置未真实应用：%+v", result)
	}
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ports-real-http") }))
	defer httpServer.Close()
	proxy, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", httpPort))
	transport := &http.Transport{Proxy: http.ProxyURL(proxy)}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	response, err := client.Get(httpServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(body) != "ports-real-http" {
		t.Fatalf("HTTP真实代理响应不正确：%q", body)
	}
	connection := connectSocks(t, startEcho(t), socksPort)
	assertEcho(t, connection, "separate-socks")
	connection.Close()
	featureCall(t, e, "core.mode", map[string]string{"mode": "direct"})
	udpEcho, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer udpEcho.Close()
	go func() {
		buffer := make([]byte, 256)
		n, addr, err := udpEcho.ReadFromUDP(buffer)
		if err == nil {
			udpEcho.WriteToUDP(buffer[:n], addr)
		}
	}()
	udpClient, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: socksPort})
	if err != nil {
		t.Fatal(err)
	}
	defer udpClient.Close()
	udpClient.SetDeadline(time.Now().Add(3 * time.Second))
	targetPort := udpEcho.LocalAddr().(*net.UDPAddr).Port
	payload := append([]byte{0, 0, 0, 1, 127, 0, 0, 1, byte(targetPort >> 8), byte(targetPort)}, []byte("separate-socks-udp")...)
	if _, err := udpClient.Write(payload); err != nil {
		t.Fatal(err)
	}
	received := make([]byte, 256)
	n, err := udpClient.Read(received)
	if err != nil || n < 10 || string(received[10:n]) != "separate-socks-udp" {
		t.Fatalf("独立SOCKS UDP真实转发失败：%x %v", received[:n], err)
	}
	featureCall(t, e, "core.mode", map[string]string{"mode": "rule"})
	var configuredPort int
	e.systemProxySetter = func(enabled bool, port int) error {
		if enabled {
			configuredPort = port
		}
		return nil
	}
	result = featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": true})
	if !result.OK || configuredPort != httpPort {
		t.Fatalf("Mixed=0时系统代理未使用HTTP监听：%+v port=%d", result, configuredPort)
	}
	featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": false})
	snapshot := e.snapshotLocked()
	if snapshot.UploadTotal <= 0 || snapshot.DownloadTotal <= 0 {
		t.Fatal("独立端口的真实流量未统计")
	}
	loaded, err := loadSettings(e.dataDir)
	if err != nil || !loaded.PortsConfigured || loaded.Ports.HTTP != httpPort {
		t.Fatalf("手动端口选择/严格标记未保存：%+v %v", loaded, err)
	}
}

func TestAllPortsDisabledStillForwardsPacketFlowAndRefusesSystemProxy(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	result := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"ports": map[string]any{"mixed": 0, "http": 0, "socks": 0}}})
	if !result.OK {
		t.Fatal(result.Error)
	}
	result = featureCall(t, e, "core.start", StartOptions{Config: e.sourceConfig, Revision: "tun-only", ConfirmReconnect: true})
	if !result.OK || e.state != "running" || e.port != 0 || len(e.localListeners) != 0 {
		t.Fatalf("全0端口未形成TUN-only内核：%+v", result)
	}
	called := false
	e.systemProxySetter = func(bool, int) error { called = true; return nil }
	result = featureCall(t, e, "core.systemProxy", map[string]bool{"enabled": true})
	if result.OK || result.Error.Code != "SYSTEM_PROXY_PORT_DISABLED" || called {
		t.Fatalf("全0端口仍设置系统代理：%+v", result)
	}
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	go func() {
		data := make([]byte, 100)
		n, addr, err := udp.ReadFromUDP(data)
		if err == nil {
			udp.WriteToUDP(data[:n], addr)
		}
	}()
	writer := &packetTestWriter{packets: make(chan []byte, 10)}
	device, err := newPacketDevice(writer)
	if err != nil {
		t.Fatal(err)
	}
	defer device.Close()
	packet := ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), netip.MustParseAddr("127.0.0.1"), 44001, uint16(udp.LocalAddr().(*net.UDPAddr).Port), []byte("tun-only"))
	if !device.inject(packet) {
		t.Fatal("TUN-only包注入失败")
	}
	reply := waitPacket(t, writer.packets, 4)
	if string(reply[int(reply[0]&15)*4+8:]) != "tun-only" {
		t.Fatal("全0端口破坏了真实PacketFlow转发")
	}
	handoff, err := e.ExportHandoff()
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(handoff)
	var decoded RuntimeHandoff
	json.Unmarshal(data, &decoded)
	featureCall(t, e, "core.stop", map[string]any{})
	if _, err := e.RestoreHandoff(decoded); err != nil || e.port != 0 || configPorts(e.current) != (PortSettings{}) {
		t.Fatalf("0端口交接恢复失败：%v", err)
	}
}

func TestDNSOverridesEmptyInheritanceValidationAndUserAgent(t *testing.T) {
	configuration := "dns:\n  nameserver: [127.0.0.1:5544]\n  ipv6: true\n  fallback-filter: {geoip: true, geoip-code: CN}\nrules: ['MATCH,DIRECT']\n"
	e := featureEngine(t, configuration)
	before := e.configHash
	result := featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"dns": map[string]any{"nameserver": []any{}, "ipv6": nil, "fallback-filter": map[string]any{}}}})
	if !result.OK || e.settings.DNS != nil || !e.settingsReconnectLocked() || e.configHash != before {
		t.Fatalf("DNS空值没有继承订阅：%+v", result)
	}
	for _, bad := range []map[string]any{{"unknown-field": nil}, {"enable": false}, {"prefer-h3": "true"}, {"cache-max-size": 1.5}, {"fake-ip-range": "::1/64"}, {"nameserver": []any{"not-a-scheme://x"}}, {"default-nameserver": []any{"tls://resolver.invalid"}}, {"nameserver-policy": map[string]any{"x.invalid": 3}}, {"fallback-filter": map[string]any{"ipcidr": []any{"bad-cidr"}}}} {
		result = featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"dns": bad}})
		if result.OK || e.settings.DNS != nil || e.generation != 1 {
			t.Fatalf("无效DNS设置已保存/修改核心：%+v", bad)
		}
	}
	result = featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"dns": map[string]any{"ipv6": false, "cache-max-size": 0, "fallback-filter": map[string]any{"geoip": false, "geoip-code": ""}}}})
	if !result.OK || e.current.DNS.IPv6 != true || e.generation != 1 {
		t.Fatalf("保存DNS误改活动解析器：%+v", result)
	}
	data, _, err := e.normalizeSettings(configuration, "rule", false, e.port, e.settings)
	if err != nil {
		t.Fatal(err)
	}
	// 完整解析只在此测试无活动实例的隔离子进程中运行。
	var raw map[string]any
	jsonData, _ := json.Marshal(e.settings.DNS)
	json.Unmarshal(jsonData, &raw)
	if raw["ipv6"] != false || raw["cache-max-size"] != float64(0) {
		t.Fatal("false/0被当成空覆盖吞掉")
	}
	if len(data) == 0 {
		t.Fatal("未生成候选")
	}
	var normalized map[string]any
	yaml.Unmarshal(data, &normalized)
	filter := normalized["dns"].(map[string]any)["fallback-filter"].(map[string]any)
	if filter["geoip"] != false || filter["geoip-code"] != nil {
		t.Fatal("非空 fallback-filter 没有整体替换订阅字段")
	}
	result = featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"subscriptionUserAgent": "Nodex/custom"}})
	if !result.OK || e.settings.SubscriptionUserAgent != "Nodex/custom" {
		t.Fatal("UA未保存")
	}
	for _, ua := range []string{"", "header\r\ninject", " trailing "} {
		if featureCall(t, e, "settings.set", map[string]any{"patch": map[string]any{"subscriptionUserAgent": ua}}).OK {
			t.Fatal("无效UA被接受")
		}
	}
	stored, err := os.ReadFile(filepath.Join(e.dataDir, "core-settings.json"))
	if err != nil || len(stored) == 0 {
		t.Fatal("设置未持久化")
	}
}
