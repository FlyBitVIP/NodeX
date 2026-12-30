//go:build !android && nodex_geo_bundle

package coreadapter

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestBundledGeoColdStartWithoutDownload(t *testing.T) {
	var requests atomic.Int32
	offline := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		http.Error(w, "offline", http.StatusServiceUnavailable)
	}))
	defer offline.Close()
	for _, dat := range []bool{false, true} {
		t.Run(fmt.Sprintf("geodata-mode=%t", dat), func(t *testing.T) {
			engine := NewEngine()
			if err := engine.Initialize(t.TempDir()); err != nil {
				t.Fatal(err)
			}
			engine.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
			engine.settings.Overrides["geo-auto-update"] = false
			config := fmt.Sprintf(`
geodata-mode: %t
geox-url: {geoip: %[2]q, mmdb: %[2]q, asn: %[2]q, geosite: %[2]q}
rule-providers:
  offline-cn:
    type: http
    behavior: domain
    format: mrs
    interval: 31536000
    url: %[2]q
    path-in-bundle: geo/geosite/cn.mrs
rules:
  - GEOSITE,CN,DIRECT
  - GEOIP,CN,DIRECT,no-resolve
  - IP-ASN,13335,DIRECT,no-resolve
  - RULE-SET,offline-cn,DIRECT
  - MATCH,DIRECT
`, dat, offline.URL)
			port := 0
			payload, err := json.Marshal(StartOptions{Config: config, Revision: "first-install", Port: &port})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { engine.Invoke("core.stop", "{}") })
			var reply Reply
			if err := json.Unmarshal([]byte(engine.Invoke("core.start", string(payload))), &reply); err != nil || !reply.OK {
				t.Fatalf("离线地理规则配置无法启动：%v，%+v", err, reply.Error)
			}
			if provider := engine.current.RuleProviders["offline-cn"]; provider == nil || provider.Count() == 0 {
				t.Fatal("随包 MRS 规则集未加载")
			}
		})
	}
	if count := requests.Load(); count != 0 {
		t.Fatalf("冷启动产生了 %d 次地理资源下载", count)
	}
}
