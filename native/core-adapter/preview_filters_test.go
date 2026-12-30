package coreadapter

import (
	"slices"
	"testing"
)

// 与 packages/client/tests/preview-filters.test.ts 共用筛选条件和期望顺序，
// 检查客户端预览与 Mihomo 实际筛选结果是否一致。
func TestPreviewGroupFilterParity(t *testing.T) {
	config := `proxies:
  - {name: Tokyo, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
  - {name: Keep, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
  - {name: SG-1, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
  - {name: sg-slow, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
  - {name: SG-2, type: trojan, server: 127.0.0.1, port: 1, password: test}
proxy-providers:
  Z:
    type: inline
    payload:
      - {name: SG-3, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
      - {name: Tokyo-3, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
  A:
    type: inline
    filter: "(?i)sg\x60Tokyo"
    exclude-type: ssr
    exclude-filter: test
    override: {additional-prefix: Provider-}
    payload:
      - {name: Tokyo-2, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
      - {name: SG-4, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
      - {name: SG-5, type: ssr, server: 127.0.0.1, port: 1, cipher: aes-128-cfb, password: test}
      - {name: SG-test, type: ss, server: 127.0.0.1, port: 1, cipher: aes-128-gcm, password: test}
proxy-groups:
  - {name: auto, type: url-test, url: "http://127.0.0.1:1/", include-all-proxies: true, filter: "(?i)^sg", exclude-filter: slow}
  - {name: main, type: select, proxies: [DIRECT, auto, Keep, REJECT], include-all: true, filter: "(?i)sg", exclude-filter: "slow\x60^REJECT$", exclude-type: Trojan}
  - {name: single-provider, type: select, use: [Z], filter: "Tokyo\x60SG"}
  - {name: ordered, type: select, proxies: [Keep], include-all: true, filter: "SG\x60Tokyo"}
  - {name: excluded, type: select, proxies: [DIRECT, auto, SG-1, SG-2], exclude-type: "direct|Shadowsocks|urltest"}
rules: ["MATCH,main"]
`
	e := featureEngine(t, config)
	expected := map[string][]string{
		"auto":            {"SG-1", "SG-2"},
		"main":            {"DIRECT", "auto", "Keep", "SG-1", "Provider-SG-4", "SG-3"},
		"single-provider": {"Tokyo-3", "SG-3"},
		"ordered":         {"SG-1", "SG-2", "Provider-SG-4", "SG-3", "Tokyo", "Provider-Tokyo-2", "Tokyo-3", "Keep"},
		"excluded":        {"SG-2"},
	}
	for _, group := range e.snapshotLocked().Groups {
		if want, ok := expected[group.Name]; ok {
			if !slices.Equal(group.All, want) {
				t.Errorf("分组 %s 运行成员 %v，停核预期 %v", group.Name, group.All, want)
			}
			delete(expected, group.Name)
		}
	}
	if len(expected) > 0 {
		t.Fatalf("运行内核缺少分组：%v", expected)
	}
}
