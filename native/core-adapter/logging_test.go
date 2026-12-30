package coreadapter

import (
	"strings"
	"testing"
)

func TestLogsRedactCredentialsAndSubscriptionPath(t *testing.T) {
	message := "fetch https://user:pass@example.com/api/subscription/private-token?q=secret password=hidden-value token: another-value uuid=111111 vless://private-uuid@proxy.example.com:443"
	result := redactLog(message)
	for _, secret := range []string{"user:pass", "private-token", "q=secret", "hidden-value", "another-value", "111111", "private-uuid"} {
		if strings.Contains(result, secret) {
			t.Fatalf("日志泄漏 %s：%s", secret, result)
		}
	}
	if !strings.Contains(result, "example.com") {
		t.Fatal("日志删除了诊断所需的服务主机信息")
	}
}

func TestDiagnosticURLsKeepPathsAndPorts(t *testing.T) {
	for _, endpoint := range []string{"https://www.gstatic.com/generate_204", "https://[::1]:8443/check%2Fproxy?a=1", "tls://dns.example:853"} {
		message := "Head \"" + endpoint + "\": context deadline exceeded"
		if got := redactLog(redactLog(message)); got != message {
			t.Errorf("请求端点发生变化：%q -> %q", message, got)
		}
	}
	got := redactLog("https://u:p@fixture.test:9443/check?format=json&access_token=abc123 Authorization: Bearer def456")
	if !strings.Contains(got, "https://fixture.test:9443/check?format=json") || strings.Contains(got, "abc123") || strings.Contains(got, "def456") {
		t.Fatal(got)
	}
}
