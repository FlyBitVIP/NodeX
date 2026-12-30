//go:build android && cmfa && with_gvisor

package coreadapter

import (
	"bytes"
	"fmt"
	"net/netip"
	"testing"
)

// 使用真实的 sing 入站和 Mihomo 规则引擎，只替代 VPN 宿主的应用归属查询。
func TestAndroidApplicationRouting(t *testing.T) {
	// adb 下的 Go 测试进程没有 JVM，测试域名由本机 DNS 回显，不需要 APK 地理库。
	previousGeo := openBundledGeoResource
	openBundledGeoResource = nil
	t.Cleanup(func() { openBundledGeoResource = previousGeo })
	for i, tc := range []struct {
		mode    string
		unknown bool
		want    string
	}{
		{"strict", false, "DIRECT"},
		{"always", false, "DIRECT"},
		{"strict", true, "OTHER"},
		{"off", false, "OTHER"},
	} {
		t.Run(fmt.Sprintf("%s/unknown=%t", tc.mode, tc.unknown), func(t *testing.T) {
			dns := startFeatureDNS(t, "127.0.0.1")
			e := featureEngine(t, fmt.Sprintf(`ipv6: false
find-process-mode: '%s'
dns: {enhanced-mode: fake-ip, nameserver: ['%s']}
proxies: [{name: OTHER, type: direct}]
rules: ['PROCESS-NAME,com.example.browser,DIRECT', 'MATCH,OTHER']
`, tc.mode, dns))
			previous := androidProtection.Swap(newProtectState(&trafficApplicationHandler{unknown: tc.unknown}))
			defer androidProtection.Store(previous)
			w := &packetTestWriter{packets: make(chan []byte, 8)}
			device, err := e.newPacketDeviceForPlatform(w, false)
			if err != nil {
				t.Fatal(err)
			}
			defer device.Close()
			const host = "stream.example.invalid"
			src, dst := uint16(42430+i), packetFlowUDPEcho(t)
			input := ipv4UDPPacket(netip.MustParseAddr("198.18.0.1"), allocatedRecordTestFakeIP(t, host), src, dst, []byte(host))
			if !device.inject(input) {
				t.Fatal("隧道拒绝输入")
			}
			if reply := waitPacket(t, w.packets, 4); !bytes.HasSuffix(reply, []byte(host)) {
				t.Fatalf("UDP 回包不符：%x", reply)
			}
			if got := packetFlowUDPRoutes(src, dst)[host]; got != tc.want {
				t.Fatalf("应用分流实际出口 %q，期望 %q", got, tc.want)
			}
		})
	}
}
