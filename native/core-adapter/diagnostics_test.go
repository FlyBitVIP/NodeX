package coreadapter

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestConnectivityUsesExplicitProxyAndDoesNotFakeFailureDelay(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	var calls atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead || r.URL.Host != "service.invalid" {
			t.Errorf("探测没有使用指定代理的绝对URL：%s %s", r.Method, r.URL.String())
		}
		calls.Add(1)
		if r.URL.Path == "/bad" {
			w.WriteHeader(http.StatusForbidden)
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer proxy.Close()
	port, _ := strconv.Atoi(proxy.URL[len("http://127.0.0.1:"):])
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	results := probeServices(ctx, port, []serviceTarget{{"ok", "http://service.invalid/ok"}, {"bad", "http://service.invalid/bad"}})
	if calls.Load() != 2 || results[0].Status != "ok" || results[0].Delay == nil || results[1].Status != "error" || results[1].Delay != nil || results[1].StatusCode != 403 {
		t.Fatalf("真实检测/失败状态不正确：%+v", results)
	}
}

func TestStoppedDiagnosticsExplicitlyReportsNotConnected(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	var reply struct {
		OK   bool `json:"ok"`
		Data struct {
			Services []ServiceResult `json:"services"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(e.Invoke("diagnostics.get", "{}")), &reply); err != nil {
		t.Fatal(err)
	}
	if !reply.OK || len(reply.Data.Services) != 3 {
		t.Fatalf("未连接状态返回不完整：%+v", reply)
	}
	for _, service := range reply.Data.Services {
		if service.Status != "not_connected" || service.Delay != nil {
			t.Fatalf("未运行时伪造站点检测：%+v", service)
		}
	}
}
