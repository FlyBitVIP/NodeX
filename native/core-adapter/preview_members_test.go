package coreadapter

import (
	"errors"
	"testing"
)

// 同一份静态配置可以还原脚本替换后的成员，但不能越过来源、过滤器或在线组。
func TestPreviewChainStaticMembership(t *testing.T) {
	raw, err := decodePreviewConfig([]byte(`proxies:
  - {name: Out, type: socks5, server: 127.0.0.1, port: 8080, dialer-proxy: Outer}
  - {name: Local, type: socks5, server: 127.0.0.1, port: 8081}
proxy-providers:
  nodes:
    type: inline
    filter: '^SG'
    exclude-filter: test
    payload:
      - {name: SG, type: socks5, server: 127.0.0.1, port: 8082}
      - {name: SG-test, type: socks5, server: 127.0.0.1, port: 8083}
      - {name: HK, type: socks5, server: 127.0.0.1, port: 8084}
  other: {type: inline, payload: [{name: Other, type: socks5, server: 127.0.0.1, port: 8085}]}
  online: {type: http, url: 'https://invalid.example/proxies'}
proxy-groups:
  - {name: Outer, type: select, proxies: [Entry]}
  - {name: Entry, type: fallback, use: [nodes]}
`))
	if err != nil {
		t.Fatal(err)
	}
	cfg := preparedPreviewConfig{raw: raw}
	cfg.indexNodes()
	for _, tc := range []struct {
		options, member string
		valid           bool
	}{
		{"use: [nodes]", "SG", true},
		{"use: [nodes]", "HK", false},
		{"use: [nodes]", "SG-test", false},
		{"use: [nodes]", "Local", false},
		{"use: [nodes]", "Other", false},
		{"use: [online]", "SG", false},
		{"include-all: true, filter: '(?i)^sg'", "SG", true},
		{"include-all: true, exclude-type: Socks5", "SG", false},
		{"include-all-providers: true", "Other", true},
		{"include-all-proxies: true", "SG", false},
		{"include-all-proxies: true", "Local", true},
		{"proxies: [Local], filter: '^SG'", "Local", true},
		{"include-all-proxies: true, filter: '^SG'", "Local", false},
		{"include-all: true, exclude-filter: '^SG'", "SG", false},
		{"include-all: true, filter: '['", "SG", false},
	} {
		group, err := decodePreviewConfig([]byte("{name: Entry, type: fallback, " + tc.options + "}"))
		if err != nil {
			t.Fatal(err)
		}
		raw["proxy-groups"].([]any)[1] = group
		route, err := cfg.route("Out", nil, map[string]string{"Outer": "Entry", "Entry": tc.member})
		var api *APIError
		if tc.valid {
			if err != nil || route.entry["name"] != tc.member || len(route.via) != 1 {
				t.Errorf("%s / %s 应使用指定前置节点：%v", tc.options, tc.member, err)
			}
		} else if !errors.As(err, &api) || api.Code != "PREVIEW_UNSUPPORTED" {
			t.Errorf("%s / %s 应拒绝未确认的成员：%v", tc.options, tc.member, err)
		}
	}
}
