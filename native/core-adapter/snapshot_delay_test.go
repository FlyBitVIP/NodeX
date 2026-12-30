package coreadapter

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSnapshotDistinguishesFailedAndUntestedNodeDelay(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(target.Close)
	rejecting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	t.Cleanup(rejecting.Close)
	rejectingPort := rejecting.Listener.Addr().(*net.TCPAddr).Port
	e := featureEngine(t, fmt.Sprintf(`proxies:
  - {name: Passed, type: socks5, server: 127.0.0.1, port: %d}
  - {name: Failed, type: http, server: 127.0.0.1, port: %d}
  - {name: Untested, type: http, server: 127.0.0.1, port: %d}
  - {name: OtherURL, type: http, server: 127.0.0.1, port: %d}
rules: ['MATCH,Passed']
`, upstream.Port, rejectingPort, rejectingPort, rejectingPort))
	e.mu.Lock()
	e.settings.TestURL = target.URL
	e.mu.Unlock()

	if reply := featureCall(t, e, "core.delay", map[string]any{"name": "Passed", "timeout": 2000}); !reply.OK {
		t.Fatalf("成功节点测速失败：%+v", reply.Error)
	}
	for name, url := range map[string]string{"Failed": target.URL, "OtherURL": target.URL + "/other"} {
		reply := featureCall(t, e, "core.delay", map[string]any{"name": name, "url": url, "timeout": 2000})
		if reply.OK || reply.Error == nil || reply.Error.Code != "DELAY_FAILED" {
			t.Fatalf("%s 未返回预期的测速错误：%+v", name, reply)
		}
	}

	value, err := e.invoke("core.snapshot", "{}")
	if err != nil {
		t.Fatal(err)
	}
	nodes := make(map[string]ProxyNode)
	for _, node := range value.(Snapshot).Nodes {
		nodes[node.Name] = node
	}
	if passed := nodes["Passed"]; passed.Delay == nil || *passed.Delay == 0 || passed.DelayStatus != "" {
		t.Fatalf("成功节点应有正数延迟：%+v", passed)
	}
	if failed := nodes["Failed"]; failed.Delay != nil || failed.DelayStatus != "failed" {
		t.Fatalf("失败节点不应显示为未测速：%+v", failed)
	}
	for _, name := range []string{"Untested", "OtherURL"} {
		if node := nodes[name]; node.Name == "" || node.Delay != nil || node.DelayStatus != "" {
			t.Fatalf("未对当前地址测速的节点应保持未测速：%+v", node)
		}
	}
}
