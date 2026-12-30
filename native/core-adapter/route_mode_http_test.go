package coreadapter

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

// 浏览器通过 HTTP CONNECT 复用 TLS 连接。验证来回切换模式时，后续请求
// 实际走新出口，且同一模式下仍能复用连接。
func TestRouteModeSwitchReconnectsHTTPKeepAlive(t *testing.T) {
	ruleExit, globalExit := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	defer target.Close()
	targetPort := target.Listener.Addr().(*net.TCPAddr).Port
	engine := featureEngine(t, fmt.Sprintf(`mode: rule
proxies:
  - {name: Regional, type: socks5, server: 127.0.0.1, port: %d}
  - {name: Unified, type: socks5, server: 127.0.0.1, port: %d}
rules: ['MATCH,Regional']
`, ruleExit.port, globalExit.port))
	generation := engine.generation
	if reply := featureCall(t, engine, "core.select", map[string]string{"group": "GLOBAL", "name": "Unified"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	transport := target.Client().Transport.(*http.Transport).Clone()
	transport.Proxy = http.ProxyURL(&url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", engine.port)})
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	for _, stage := range []struct {
		mode                   string
		ruleCount, globalCount int
	}{{"rule", 1, 0}, {"global", 1, 1}, {"rule", 2, 1}} {
		for range 2 {
			if reply := featureCall(t, engine, "core.mode", map[string]string{"mode": stage.mode}); !reply.OK {
				t.Fatal(reply.Error)
			}
			response, err := client.Get(target.URL)
			if err != nil {
				t.Fatalf("%s 模式请求失败：%v", stage.mode, err)
			}
			body, err := io.ReadAll(response.Body)
			_ = response.Body.Close()
			if err != nil || response.StatusCode != http.StatusOK || string(body) != "ok" {
				t.Fatalf("%s 模式未返回目标响应：%d %q %v", stage.mode, response.StatusCode, body, err)
			}
		}
		if gotRule, gotGlobal := ruleExit.count(targetPort), globalExit.count(targetPort); gotRule != stage.ruleCount || gotGlobal != stage.globalCount {
			t.Fatalf("%s 模式实际出口错误：规则 %d（期望 %d），全局 %d（期望 %d）", stage.mode, gotRule, stage.ruleCount, gotGlobal, stage.globalCount)
		}
		if engine.generation != generation {
			t.Fatal("模式切换重启了内核")
		}
	}
}
