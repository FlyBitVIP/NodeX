package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/tunnel/statistic"
)

// 所有检测请求均由本地模拟服务应答，不访问公网。
func TestServiceRulesClassifyResponses(t *testing.T) {
	tests := []struct {
		name, want, region string
		response           func(serviceProbeRequest) *ProbeResult
	}{
		{"google", serviceAvailable, "", func(serviceProbeRequest) *ProbeResult { return &ProbeResult{StatusCode: 204} }},
		{"github", serviceRestricted, "", func(serviceProbeRequest) *ProbeResult { return &ProbeResult{StatusCode: 403} }},
		{"youtube", serviceUnsupportedRegion, "JP", func(serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 200, Body: `{"GL":"JP"} YouTube Premium is not available in your country`}
		}},
		{"chatgpt", serviceAvailable, "US", func(req serviceProbeRequest) *ProbeResult {
			if strings.Contains(req.url, "cdn-cgi/trace") {
				return &ProbeResult{StatusCode: 200, Body: "loc=US\n"}
			}
			return &ProbeResult{StatusCode: 403, Body: "Request is not allowed. Please try again later."}
		}},
		{"claude", serviceUnsupportedRegion, "HK", func(serviceProbeRequest) *ProbeResult { return &ProbeResult{StatusCode: 200, Body: "loc=HK\n"} }},
		{"gemini", serviceAvailable, "JP", func(serviceProbeRequest) *ProbeResult { return &ProbeResult{StatusCode: 200, Body: `,2,1,200,"JPN"`} }},
		{"netflix", serviceAvailable, "US", func(serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 200, Body: `{"targets":[{"location":{"country":"US"}}]}`}
		}},
		{"disney-plus", serviceComingSoon, "JP", func(req serviceProbeRequest) *ProbeResult {
			body := `{"countryCode":"JP","inSupportedLocation":false}`
			if strings.HasSuffix(req.url, "/devices") {
				body = `{"assertion":"fixture-assertion"}`
			}
			if strings.HasSuffix(req.url, "/token") {
				body = `{"refresh_token":"fixture-refresh"}`
			}
			return &ProbeResult{StatusCode: 200, Body: body}
		}},
		{"prime-video", serviceAvailable, "DE", func(serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 200, Body: `{"currentTerritory":"DE"}`}
		}},
		{"spotify", serviceAvailable, "SE", func(serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 200, Url: "https://www.spotify.com/api/fixture", Body: `{"countryCode":"SE"}`}
		}},
		{"tiktok", serviceAvailable, "GB", func(serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 200, Body: `{"webapp.app-context":{"region":"GB"}}`}
		}},
		{"discord", serviceAvailable, "SG", func(serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 200, Body: `{"country_code":"SG"}`}
		}},
		{"bilibili", serviceAvailable, "CN", func(serviceProbeRequest) *ProbeResult { return &ProbeResult{StatusCode: 200, Body: `{"code":0}`} }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			selected, err := selectedServiceCheckers([]string{test.name}, serviceCheckers)
			if err != nil {
				t.Fatal(err)
			}
			calls := 0
			env := serviceEnv{ctx: context.Background(), timeout: time.Second, sender: func(_ context.Context, req serviceProbeRequest) *ProbeResult {
				calls++
				result := test.response(req)
				result.Delay = 27
				result.Chains = []string{"fixture-leaf", "fixture-group"}
				return result
			}}
			result := runServiceCheck(env, selected[0])
			if result.Name != test.name || result.Status != test.want || result.Region != test.region || result.Delay != 27 || result.CheckedAt == "" || calls == 0 || !reflect.DeepEqual(result.Chains, []string{"fixture-leaf", "fixture-group"}) {
				t.Fatalf("服务响应判定与预期不符，%+v calls=%d", result, calls)
			}
		})
	}
}

func TestServiceSelectionValidatesAndDeduplicates(t *testing.T) {
	all, err := selectedServiceCheckers(nil, serviceCheckers)
	if err != nil || len(all) != 13 {
		t.Fatalf("默认目标错误：%d %v", len(all), err)
	}
	selected, err := selectedServiceCheckers([]string{"chatgpt", "google", "chatgpt"}, serviceCheckers)
	if err != nil || len(selected) != 2 || selected[0].name != "chatgpt" || selected[1].name != "google" {
		t.Fatalf("顺序/去重错误：%+v %v", selected, err)
	}
	if _, err = selectedServiceCheckers([]string{"http://arbitrary.invalid"}, serviceCheckers); err == nil {
		t.Fatal("RPC不应接受任意检测目标")
	}
	result := itemFrom(&ProbeResult{Error: serviceTimeout, Delay: 31, Message: "fixture timeout"})
	if result.Status != serviceTimeout || result.Delay != 0 {
		t.Fatalf("失败伪造延迟：%+v", result)
	}
}

func TestServiceSweepLimitsConcurrencyAndReportsRealState(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	var active, peak atomic.Int32
	entered, release := make(chan struct{}, 13), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := e.servicesWith(`{}`, serviceTestOptions{sender: func(ctx context.Context, _ serviceProbeRequest) *ProbeResult {
			n := active.Add(1)
			defer active.Add(-1)
			for {
				old := peak.Load()
				if old >= n || peak.CompareAndSwap(old, n) {
					break
				}
			}
			entered <- struct{}{}
			select {
			case <-release:
				return &ProbeResult{Error: serviceFailed}
			case <-ctx.Done():
				return &ProbeResult{Error: serviceTimeout}
			}
		}})
		done <- err
	}()
	for i := 0; i < serviceCheckConcurrency; i++ {
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			close(release)
			t.Fatal("未填满受限检测队列")
		}
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if peak.Load() != serviceCheckConcurrency {
		t.Fatalf("并发上限错误：%d", peak.Load())
	}
	featureCall(t, e, "core.stop", nil)
	if _, err := e.servicesWith(`{}`, serviceTestOptions{}); err == nil {
		t.Fatal("未连接时不应伪造可用结果")
	}
}

func TestServiceProgressPublishesFastStatusAndExitWhileSlowServiceIsPending(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	release := make(chan struct{})
	var releaseSlow sync.Once
	unblock := func() { releaseSlow.Do(func() { close(release) }) }
	defer unblock()
	exit := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "ip=8.8.4.4\nloc=JP\n")
	}))
	defer exit.Close()
	options := serviceTestOptions{egressEndpoint: exit.URL, checkers: []serviceChecker{
		{"google", func(serviceEnv) ServiceCheckItem {
			return ServiceCheckItem{Status: serviceAvailable, Delay: 4, Chains: []string{"DIRECT"}}
		}},
		{"github", func(env serviceEnv) ServiceCheckItem {
			select {
			case <-release:
			case <-env.ctx.Done():
			}
			return ServiceCheckItem{Status: serviceTimeout}
		}},
	}}
	initial, err := e.serviceRequest(`{"names":["google","github"],"requestId":"sweep-a"}`, options)
	if err != nil || !initial.(ServiceChecks).Running {
		t.Fatalf("未立即开始: %v %v", initial, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		reply, err := e.serviceRequest(`{"requestId":"sweep-a"}`, options)
		if err != nil {
			t.Fatal(err)
		}
		part := reply.(ServiceChecks)
		if len(part.Items) == 1 && part.Items[0].IP != "" {
			if !part.Running || part.Items[0].Name != "google" || part.Items[0].Delay != 4 || part.Items[0].IP != "8.8.4.4" {
				t.Fatalf("慢服务结束前返回的状态不正确: %+v", part)
			}
			unblock()
			for time.Now().Before(deadline) {
				reply, err = e.serviceRequest(`{"requestId":"sweep-a"}`, options)
				if err != nil {
					t.Fatal(err)
				}
				final := reply.(ServiceChecks)
				if !final.Running && len(final.Items) == 2 {
					return
				}
				time.Sleep(time.Millisecond)
			}
			t.Fatal("慢服务完成后没有结束批次")
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("等待慢服务时没有发布快服务及其出口")
}

func TestServiceRepeatedCheckCancelsOnlyOlderSameService(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	started := make(chan struct{})
	old := make(chan error, 1)
	go func() {
		_, err := e.servicesWith(`{"names":["google"]}`, serviceTestOptions{sender: func(ctx context.Context, _ serviceProbeRequest) *ProbeResult {
			select {
			case <-started:
			default:
				close(started)
			}
			<-ctx.Done()
			return &ProbeResult{Error: serviceTimeout}
		}})
		old <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("旧检测未开始")
	}
	newValue, err := e.servicesWith(`{"names":["google"]}`, serviceTestOptions{sender: func(context.Context, serviceProbeRequest) *ProbeResult {
		return &ProbeResult{StatusCode: 204, Delay: 7}
	}})
	if err != nil || newValue.(ServiceChecks).Items[0].Status != serviceAvailable {
		t.Fatalf("新检测失败：%+v %v", newValue, err)
	}
	select {
	case err := <-old:
		if api, ok := err.(*APIError); !ok || api.Code != "STALE_OPERATION" {
			t.Fatalf("旧结果没有废弃：%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("旧检测没有取消")
	}
}

func TestServiceRequestsFollowActualRulesAndPreserveBusinessConnections(t *testing.T) {
	a, acceptedA := startSocksUpstream(t)
	b, acceptedB := startSocksUpstream(t)
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.UserAgent() != serviceBrowserUserAgent {
			t.Error("服务检测UA未遵循参考实现")
		}
		if r.Method != http.MethodGet {
			t.Error("服务检测必须用GET而非HEAD")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer endpoint.Close()
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }))
	defer other.Close()
	exit := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "ip=8.8.4.4\nloc=JP\n") }))
	defer exit.Close()
	port := endpoint.Listener.Addr().(*net.TCPAddr).Port
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}, {name: B, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['DST-PORT,%d,A','MATCH,B']", a.Port, b.Port, port))
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertFirstEchoAccounted(t, connection, "before-service-check")
	generation, selections := e.generation, currentSelections()
	historyA, historyB := allProxies()["A"].DelayHistory(), allProxies()["B"].DelayHistory()
	up, down := statistic.DefaultManager.Total()
	beforeA, beforeB := acceptedA.Load(), acceptedB.Load()
	value, err := e.servicesWith(`{}`, serviceTestOptions{checkers: []serviceChecker{{"google", checkReachable(endpoint.URL)}, {"github", checkReachable(other.URL)}}, egressEndpoint: exit.URL})
	if err != nil {
		t.Fatal(err)
	}
	result := value.(ServiceChecks)
	if len(result.Items) != 2 || result.Generation != generation || result.RouteKey == "" {
		t.Fatalf("响应合同错误：%+v", result)
	}
	for i, item := range result.Items {
		want := []string{"A", "B"}[i]
		if item.Status != serviceAvailable || len(item.Chains) == 0 || item.Chains[0] != want || item.IP != "8.8.4.4" || item.CountryCode != "JP" {
			t.Fatalf("未使用真实服务路由/出口：%+v", item)
		}
	}
	if acceptedA.Load()-beforeA != 2 || acceptedB.Load()-beforeB != 2 {
		t.Fatalf("服务和出口请求未固定各自真实叶节点：A=%d B=%d", acceptedA.Load()-beforeA, acceptedB.Load()-beforeB)
	}
	afterUp, afterDown := statistic.DefaultManager.Total()
	if e.generation != generation || e.mode != "rule" || !reflect.DeepEqual(selections, currentSelections()) || !reflect.DeepEqual(historyA, allProxies()["A"].DelayHistory()) || !reflect.DeepEqual(historyB, allProxies()["B"].DelayHistory()) || up != afterUp || down != afterDown {
		t.Fatal("辅助检测改变了配置/选择/节点健康/业务统计")
	}
	assertEcho(t, connection, "service-check-preserved")
	encoded, _ := json.Marshal(result)
	if strings.Contains(string(encoded), "statusCode") {
		t.Fatal("公共响应泄露私有ProbeResult")
	}
}

func TestServiceLateResultAndPanicAreContained(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	done := make(chan error, 1)
	go func() {
		_, err := e.servicesWith(`{"names":["google"]}`, serviceTestOptions{sender: func(context.Context, serviceProbeRequest) *ProbeResult {
			once.Do(func() { close(started) })
			<-release
			return &ProbeResult{StatusCode: 204}
		}})
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("检测未开始")
	}
	featureCall(t, e, "core.mode", map[string]any{"mode": "direct"})
	close(release)
	if err := <-done; err == nil {
		t.Fatal("模式改变后错误接收了旧结果")
	}
	item := runServiceCheck(serviceEnv{ctx: context.Background(), timeout: time.Second}, serviceChecker{"fixture", func(serviceEnv) ServiceCheckItem { panic("fixture") }})
	if item.Status != serviceFailed || item.Name != "fixture" || item.CheckedAt == "" {
		t.Fatalf("panic传播/缺少最终状态：%+v", item)
	}
}

func TestServiceBodyCapsAndStopsAfterMarker(t *testing.T) {
	if body := readServiceBody(strings.NewReader("0123456789"), 4, nil); body != "0123" {
		t.Fatalf("超出正文上限：%q", body)
	}
	input := strings.Repeat("a", 32765) + "MARKER" + strings.Repeat("b", 70000)
	body := readServiceBody(strings.NewReader(input), serviceScanMaxBody, func(tail string) bool { return strings.Contains(tail, "MARKER") })
	if len(body) > 65536 || !strings.Contains(body, "MARKER") {
		t.Fatalf("扫描未及时结束：%d", len(body))
	}
}

func TestServiceRequestsUseRealDirectGlobalAndRuleModes(t *testing.T) {
	upstream, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/exit" {
			_, _ = io.WriteString(w, "ip=8.8.4.4\nloc=JP\n")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer target.Close()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,REJECT']", upstream.Port))
	if reply := featureCall(t, e, "core.select", map[string]any{"group": "GLOBAL", "name": "A"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	for _, mode := range []string{"rule", "global", "direct"} {
		if reply := featureCall(t, e, "core.mode", map[string]any{"mode": mode}); !reply.OK {
			t.Fatal(reply.Error)
		}
		before := accepted.Load()
		value, err := e.servicesWith(`{}`, serviceTestOptions{checkers: []serviceChecker{{"google", checkReachable(target.URL)}}, egressEndpoint: target.URL + "/exit"})
		if err != nil {
			t.Fatal(err)
		}
		item := value.(ServiceChecks).Items[0]
		if mode == "rule" {
			if item.Status != serviceFailed || item.Delay != 0 || item.IP != "" || accepted.Load() != before {
				t.Fatalf("规则REJECT被辅助探测绕过：%+v", item)
			}
			continue
		}
		want, dials := "DIRECT", int32(0)
		if mode == "global" {
			want, dials = "A", 2
		}
		if item.Status != serviceAvailable || item.IP != "8.8.4.4" || len(item.Chains) == 0 || item.Chains[0] != want || accepted.Load()-before != dials {
			t.Fatalf("mode=%s 未遵循真实出口：%+v dials=%d", mode, item, accepted.Load()-before)
		}
	}
}

func TestServiceRedirectFailureDoesNotKeepPreviousHopIP(t *testing.T) {
	for _, blocked := range []bool{true, false} {
		t.Run(fmt.Sprintf("final-blocked=%v", blocked), func(t *testing.T) {
			a, acceptedA := startSocksUpstream(t)
			b, acceptedB := startSocksUpstream(t)
			final := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusForbidden) }))
			defer final.Close()
			first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, final.URL, http.StatusFound) }))
			defer first.Close()
			var ipRequests atomic.Int32
			exit := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				ipRequests.Add(1)
				_, _ = io.WriteString(w, "ip=8.8.4.4\nloc=JP\n")
			}))
			defer exit.Close()
			finalRule := "B"
			if blocked {
				finalRule = "REJECT"
			}
			e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}, {name: B, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['DST-PORT,%d,A','MATCH,%s']", a.Port, b.Port, first.Listener.Addr().(*net.TCPAddr).Port, finalRule))
			value, err := e.servicesWith(`{}`, serviceTestOptions{checkers: []serviceChecker{{"google", checkReachable(first.URL)}}, egressEndpoint: exit.URL})
			if err != nil {
				t.Fatal(err)
			}
			item := value.(ServiceChecks).Items[0]
			if acceptedA.Load() != 1 {
				t.Fatalf("没有经过重定向首跳：%d", acceptedA.Load())
			}
			if blocked {
				if item.Status != serviceFailed || len(item.Chains) != 0 || item.IP != "" || ipRequests.Load() != 0 || acceptedB.Load() != 0 {
					t.Fatalf("最终连接失败却展示前一跳节点/IP：%+v requests=%d", item, ipRequests.Load())
				}
			} else {
				if item.Status != serviceRestricted || len(item.Chains) == 0 || item.Chains[0] != "B" || item.IP != "8.8.4.4" || ipRequests.Load() != 1 || acceptedB.Load() != 2 {
					t.Fatalf("HTTP受限应保留最终响应节点及其出口：%+v requests=%d", item, ipRequests.Load())
				}
			}
		})
	}
}

func TestServiceReplacementCancelsOldBatchDuringIPLookup(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	started, canceled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var once sync.Once
	ipServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		once.Do(func() { close(started) })
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-release:
		}
	}))
	defer ipServer.Close()
	defer close(release)
	old := make(chan error, 1)
	go func() {
		_, err := e.servicesWith(`{"names":["google"]}`, serviceTestOptions{sender: func(context.Context, serviceProbeRequest) *ProbeResult {
			return &ProbeResult{StatusCode: 204, Chains: []string{"DIRECT"}}
		}, egressEndpoint: ipServer.URL})
		old <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("旧批次未进入出口查询")
	}
	value, err := e.servicesWith(`{"names":["google"]}`, serviceTestOptions{sender: func(context.Context, serviceProbeRequest) *ProbeResult {
		return &ProbeResult{StatusCode: 204, Delay: 9}
	}})
	if err != nil || value.(ServiceChecks).Items[0].Status != serviceAvailable {
		t.Fatalf("新批次受旧请求取消影响：%+v %v", value, err)
	}
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("替换后未立即取消旧出口HTTP连接")
	}
	select {
	case err := <-old:
		if api, ok := err.(*APIError); !ok || api.Code != "STALE_OPERATION" {
			t.Fatalf("旧批次没有作废：%v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("旧批次仍在等待出口超时")
	}
}

func TestServiceClaimsAreIsolatedBetweenEngines(t *testing.T) {
	one, two := NewEngine(), NewEngine()
	firstCtx, firstCancel := context.WithCancel(context.Background())
	defer firstCancel()
	secondCtx, secondCancel := context.WithCancel(context.Background())
	defer secondCancel()
	checks := []serviceChecker{{name: "google"}, {name: "github"}}
	first, releaseFirst := claimServices(one, firstCtx, checks, firstCancel)
	defer releaseFirst()
	second, releaseSecond := claimServices(two, secondCtx, checks, secondCancel)
	defer releaseSecond()
	newCtx, newCancel := context.WithCancel(context.Background())
	defer newCancel()
	latest, releaseLatest := claimServices(one, newCtx, checks[:1], newCancel)
	defer releaseLatest()
	if first[0].Err() == nil || first[1].Err() == nil || second[0].Err() != nil || second[1].Err() != nil || latest[0].Err() != nil {
		t.Fatal("同服务取消未限定旧Engine批次")
	}
}
