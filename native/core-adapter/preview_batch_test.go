package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	D "github.com/miekg/dns"
)

func preparePreviewBatch(t *testing.T, e *Engine, config, url string) previewDelayOptions {
	t.Helper()
	request := previewDelayOptions{BatchAction: "prepare", Config: config, Revision: "test-version", URL: url, Timeout: 5000, ExpectedInstanceID: e.instanceID}
	reply := featureCall(t, e, "core.previewDelay", request)
	if !reply.OK || reply.Data.(map[string]any)["revision"] != request.Revision {
		t.Fatalf("批次创建失败：%+v", reply)
	}
	request.BatchID = reply.Data.(map[string]any)["batchId"].(string)
	if request.BatchID == "" || len(request.BatchID) > 64 {
		t.Fatalf("句柄长度不合要求：%d", len(request.BatchID))
	}
	request.BatchAction, request.Config, request.Name = "", "", "Local"
	t.Cleanup(func() { e.previewConfig.releaseBatch(request.BatchID) })
	return request
}

// 真实 UDP DNS、SOCKS5 和 HTTP 目标。重复入口只查一次，但每个节点仍需建立自己的代理连接。
func TestPreviewBatchRealProbesAndIsolation(t *testing.T) {
	primary, queries := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
	server, accepted := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	e := previewEngine(t)
	const probes = 128
	var builder strings.Builder
	fmt.Fprintf(&builder, "ipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxies:\n", primary)
	for i := range probes {
		fmt.Fprintf(&builder, "  - {name: Node%d, type: socks5, server: batch.test, port: %d}\n", i, server.Port)
	}
	builder.WriteString("rules: ['MATCH,DIRECT']\n")
	request := preparePreviewBatch(t, e, builder.String(), target.URL)
	other := preparePreviewBatch(t, e, previewConfig(server.Port, "127.0.0.1"), target.URL)
	if request.BatchID == other.BatchID {
		t.Fatal("相同版本号的不同订阅复用了批次句柄")
	}
	bad := request
	bad.Revision = "other-version"
	if r := featureCall(t, e, "core.previewDelay", bad); r.OK || r.Error.Code != "STALE_OPERATION" {
		t.Fatalf("错误版本号被接受：%+v", r)
	}
	if r := featureCall(t, e, "core.previewDelay", request); r.OK || r.Error.Code != "NODE_NOT_FOUND" {
		t.Fatalf("批次引用了其他订阅的 Local 节点：%+v", r)
	}
	var wg sync.WaitGroup
	for worker := range 16 {
		wg.Go(func() {
			for i := worker; i < probes; i += 16 {
				probe := request
				probe.Name = fmt.Sprintf("Node%d", i)
				result := featureCall(t, e, "core.previewDelay", probe)
				if !result.OK || result.Data.(map[string]any)["name"] != probe.Name {
					t.Errorf("批次节点 %d 测速失败：%+v", i, result)
					return
				}
			}
		})
	}
	wg.Wait()
	if accepted.Load() != probes || queries.Load() != 1 {
		t.Fatalf("预期 %d 条独立连接、1 次 DNS；实际 %d 条、%d 次", probes, accepted.Load(), queries.Load())
	}
	for range 2 {
		if r := featureCall(t, e, "core.previewDelay", previewDelayOptions{BatchAction: "release", BatchID: request.BatchID}); !r.OK {
			t.Fatalf("释放失败：%+v", r)
		}
	}
	if r := featureCall(t, e, "core.previewDelay", request); r.OK || r.Error.Code != "STALE_OPERATION" {
		t.Fatalf("释放后的句柄仍可用：%+v", r)
	}
	if r := featureCall(t, e, "core.previewDelay", other); !r.OK {
		t.Fatalf("释放影响了其他批次：%+v", r)
	}
}

func TestPreviewBatchInvalidation(t *testing.T) {
	e := previewEngine(t)
	create := func() previewDelayOptions {
		return preparePreviewBatch(t, e, previewConfig(1, "127.0.0.1"), "http://target.invalid/")
	}
	stale := func(req previewDelayOptions) {
		t.Helper()
		if reply := featureCall(t, e, "core.previewDelay", req); reply.OK || reply.Error.Code != "STALE_OPERATION" {
			t.Fatalf("批次未失效：%+v", reply)
		}
	}
	first := create()
	e.settings.TestTimeout++
	stale(first)
	second := create()
	if err := e.setSystemDNS("[\"192.0.2.10\"]"); err != nil {
		t.Fatal(err)
	}
	if err := e.setSystemDNS("[]"); err != nil {
		t.Fatal(err)
	}
	stale(second)
	third := create()
	e.previewConfig.mu.Lock()
	e.previewConfig.batches[third.BatchID].expires = time.Now().Add(-time.Minute)
	e.previewConfig.mu.Unlock()
	stale(third)
	fourth := create()
	e.mu.Lock()
	e.cancelPreviewsLocked()
	e.mu.Unlock()
	stale(fourth)
}

func TestPreviewBatchDNSParallelDualStack(t *testing.T) {
	left, leftCalls := revisionDNS(t, []string{"192.0.2.1", "192.0.2.2"}, []string{"2001:db8::1"}, 0)
	right, rightCalls := revisionDNS(t, []string{"192.0.2.2", "192.0.2.3"}, []string{"2001:db8::2"}, 0)
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{"proxy-server-nameserver": []any{left, right}}})
	if err != nil {
		t.Fatal(err)
	}
	expected := []netip.Addr{netip.MustParseAddr("192.0.2.1"), netip.MustParseAddr("192.0.2.2"), netip.MustParseAddr("192.0.2.3"), netip.MustParseAddr("2001:db8::1"), netip.MustParseAddr("2001:db8::2")}
	check := func(ctx context.Context) {
		ips, err := lookup(ctx, "ip", "multi.batch.test")
		slices.SortFunc(ips, netip.Addr.Compare)
		if err != nil || !slices.Equal(ips, expected) {
			t.Errorf("复用后地址集不完整：%v %v", ips, err)
		}
	}
	ctx := context.WithValue(t.Context(), previewBatchDNSKey{}, &previewBatchDNS{})
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(func() {
			for range 32 {
				check(ctx)
			}
		})
	}
	wg.Wait()
	if leftCalls.Load() != 2 || rightCalls.Load() != 2 {
		t.Fatalf("双栈重复查询：%d/%d", leftCalls.Load(), rightCalls.Load())
	}
	check(context.WithValue(t.Context(), previewBatchDNSKey{}, &previewBatchDNS{}))
	check(t.Context())
	if leftCalls.Load() != 6 || rightCalls.Load() != 6 {
		t.Fatalf("跨批次或非批次复用 DNS：%d/%d", leftCalls.Load(), rightCalls.Load())
	}
}

func TestPreviewBatchNetworkChangeDuringProbe(t *testing.T) {
	server, _ := startSocksUpstream(t)
	started, resume := make(chan struct{}), make(chan struct{})
	// 统一延迟测量会向同一目标发送多次请求。首次到达时通知一次，所有请求共用闸门。
	notifyStarted := sync.OnceFunc(func() { close(started) })
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		notifyStarted()
		<-resume
		w.WriteHeader(204)
	}))
	defer target.Close()
	allow := sync.OnceFunc(func() { close(resume) })
	defer allow()
	e := previewEngine(t)
	request := preparePreviewBatch(t, e, previewConfig(server.Port, "127.0.0.1"), target.URL)
	done := make(chan Reply, 1)
	go func() { done <- featureCall(t, e, "core.previewDelay", request) }()
	select {
	case <-started:
	case early := <-done:
		t.Fatalf("网络切换前意外完成：%+v", early)
	case <-time.After(6 * time.Second):
		t.Fatal("本地探测没有进入 HTTP 阶段")
	}
	for _, settings := range []string{"[\"192.0.2.1\"]", "[]"} {
		if err := e.setSystemDNS(settings); err != nil {
			t.Fatal(err)
		}
	}
	allow()
	if reply := <-done; reply.OK || reply.Error.Code != "STALE_OPERATION" {
		t.Fatalf("接受了旧网络下开始的测速：%+v", reply)
	}
}

func TestPreviewBatchDNSCancellation(t *testing.T) {
	var batch previewBatchDNS
	q := previewDNSQuestion{entry: true, host: "test.invalid", kind: D.TypeA}
	owner, stop := context.WithCancel(t.Context())
	defer stop()
	started, finished := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(finished)
		batch.lookup(owner, q, func() previewRRSet {
			close(started)
			<-owner.Done()
			return previewRRSet{err: owner.Err()}
		})
	}()
	<-started
	short, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	got := batch.lookup(short, q, func() previewRRSet {
		t.Fatal("等待者重复执行 DNS")
		return previewRRSet{}
	})
	if !errors.Is(got.err, context.DeadlineExceeded) || owner.Err() != nil {
		t.Fatalf("等待查询影响了发起者：%+v", got)
	}
	stop()
	<-finished
	answer := batch.lookup(t.Context(), q, func() previewRRSet {
		return previewRRSet{ips: []netip.Addr{netip.MustParseAddr("192.0.2.8")}}
	})
	if len(answer.ips) != 1 || answer.err != nil {
		t.Fatalf("取消后未能重新查询：%+v", answer)
	}
}

func TestPreviewBatchDNSTTLAndRetries(t *testing.T) {
	var calls atomic.Int32
	ns := previewDNSFixture(t, "udp", func(w D.ResponseWriter, q *D.Msg) {
		calls.Add(1)
		answer := new(D.Msg).SetReply(q)
		h := q.Question[0]
		answer.Answer = append(answer.Answer, &D.CNAME{Hdr: D.RR_Header{Name: h.Name, Rrtype: D.TypeCNAME, Class: D.ClassINET, Ttl: 3}, Target: "alias.batch.test."})
		for _, ip := range []string{"192.0.2.3", "192.0.2.4"} {
			answer.Answer = append(answer.Answer, &D.A{Hdr: D.RR_Header{Name: "alias.batch.test.", Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 50}, A: net.ParseIP(ip)})
		}
		_ = w.WriteMsg(answer)
	})
	endpoints, err := previewDNSEndpoints([]any{ns})
	if err != nil {
		t.Fatal(err)
	}
	q := previewDNSQuestion{endpoint: endpoints[0], host: "alias-origin.test", kind: D.TypeA, entry: true}
	var batch previewBatchDNS
	query := func() previewRRSet { return q.exchange(t.Context(), nil) }
	for range 2 {
		if result := batch.lookup(t.Context(), q, query); result.err != nil || len(result.ips) != 2 {
			t.Fatal(result)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("别名结果未复用：%d", calls.Load())
	}
	cached := batch.entries[q]
	if cached == nil || time.Until(cached.expires) > 3*time.Second {
		t.Fatal("未采用 CNAME 的短 TTL")
	}
	cached.expires = time.Now().Add(-time.Second)
	batch.lookup(t.Context(), q, query)
	if calls.Load() != 2 {
		t.Fatal("过期后没有重查")
	}

	for _, test := range []previewRRSet{
		{ips: []netip.Addr{netip.MustParseAddr("192.0.2.3")}},
		{err: errors.New("temporary")},
		{ips: []netip.Addr{netip.MustParseAddr("192.0.2.3"), netip.MustParseAddr("192.0.2.4")}, ttl: map[string]uint32{"192.0.2.3": 90, "192.0.2.4": 0}},
	} {
		var fresh previewBatchDNS
		count := 0
		for range 2 {
			fresh.lookup(t.Context(), q, func() previewRRSet { count++; return test })
		}
		if count != 2 {
			t.Fatal("复用了缺少 TTL、失败或过期的地址集")
		}
	}
}
