//go:build windows

package coreadapter

import (
	"net/url"
	"testing"
)

func TestWindowsSubscriptionProxyRespectsProtocolAndBypass(t *testing.T) {
	const servers = "http=plain.proxy:8080;https=secure.proxy:8081;socks=socks.proxy:1080"
	for _, tc := range []struct{ address, bypass, want string }{
		{"http://one.example/sub", "", "http://plain.proxy:8080"},
		{"https://one.example/sub", "", "http://secure.proxy:8081"},
		{"https://one.example/sub", "*.example", ""},
		{"https://one.example/sub", "http://*.example", "http://secure.proxy:8081"},
		{"https://one.example:9443/sub", "*.example:443", "http://secure.proxy:8081"},
		{"https://one.example:9443/sub", "*.example:9443", ""},
		{"https://intranet/sub", "<local>", ""},
		{"https://127.0.0.1/sub", "", ""},
		{"https://[::1]/sub", "<-loopback>", "http://secure.proxy:8081"},
	} {
		address, _ := url.Parse(tc.address)
		got := ""
		if proxy := windowsSubscriptionProxyURL(address, servers, tc.bypass); proxy != nil {
			got = proxy.String()
		}
		if got != tc.want {
			t.Fatalf("URL %s with bypass %s: got %s, want %s", tc.address, tc.bypass, got, tc.want)
		}
	}
}
