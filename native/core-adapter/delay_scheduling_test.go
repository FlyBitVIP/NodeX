package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/metacubex/mihomo/adapter/provider"
	"github.com/metacubex/mihomo/common/utils"
	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
)

// 用虚拟时钟控制建连和整批测试，避免依赖外网丢包或机器负载。
func TestNodeDelayBudget(t *testing.T) {
	ip := netip.MustParseAddr("192.0.2.1")
	const host = "entry.example"
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		value, err := establishNodeStream(ctx, host, func(child context.Context) (int, error) {
			round := child.Value(nodeRetryKey{}).(*nodeDialRound)
			round.candidates(child, host, nil, []netip.Addr{ip, ip})
			select {
			case <-child.Done():
				return 0, child.Err()
			case <-time.After(4200 * time.Millisecond):
				return 1, nil
			}
		})
		if err != nil || value != 1 {
			t.Fatalf("单地址在总期限内被提前取消: %d %v", value, err)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		backup := netip.MustParseAddr("2001:db8::1")
		calls := 0
		start := time.Now()
		_, err := establishNodeStream(ctx, host, func(child context.Context) (int, error) {
			round := child.Value(nodeRetryKey{}).(*nodeDialRound)
			calls++
			if calls == 1 {
				round.candidates(child, host, nil, []netip.Addr{ip})
				round.candidates(child, host, nil, []netip.Addr{backup})
				round.connected, round.wireAttempted = ip, true
				<-child.Done()
				return 0, child.Err()
			}
			out := round.candidates(child, host, nil, []netip.Addr{ip, backup})
			if len(out) != 1 || out[0] != backup || child.Err() != nil {
				t.Fatalf("备用入口未获得独立重试机会: %v %v", out, child.Err())
			}
			return 1, nil
		})
		if err != nil || calls != 2 || time.Since(start) != 4*time.Second {
			t.Fatalf("多入口耗时 %s，次数 %d: %v", time.Since(start), calls, err)
		}
	})
}

func TestNodeDelayFailureCause(t *testing.T) {
	const host = "entry.example"
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	scope := &dnsResolverScope{entry: &liveEntryDNS{ctx: ctx}}
	scope.entry.active.Store(&entryDNSResolver{ctx: ctx})
	tcp := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	calls := 0
	_, err := establishNodeStream(ctx, host, func(child context.Context) (int, error) {
		calls++
		round := child.Value(nodeRetryKey{}).(*nodeDialRound)
		if len(round.candidates(child, host, scope, []netip.Addr{netip.MustParseAddr("192.0.2.1")})) == 0 {
			return 0, resolver.ErrIPNotFound
		}
		round.wireAttempted = true
		return 0, tcp
	})
	if calls != 2 || !errors.Is(err, tcp) || errors.Is(err, resolver.ErrIPNotFound) {
		t.Fatalf("同一 IP 的重复答复掩盖了拨号错误: %d %v", calls, err)
	}
	for _, tc := range []struct {
		err  error
		want string
	}{
		{err, "连接或协议错误"},
		{errors.Join(tcp, resolver.ErrIPNotFound), "连接或协议错误"},
		{errors.Join(context.DeadlineExceeded, resolver.ErrIPNotFound), "连接超时"},
		{resolver.ErrIPNotFound, "DNS 解析失败"},
		{&net.DNSError{Name: host, IsNotFound: true}, "DNS 解析失败"},
	} {
		if actual := networkErrorKind(tc.err); actual != tc.want {
			t.Errorf("%v: got %s want %s", tc.err, actual, tc.want)
		}
	}
}

type delayHealthProxy struct {
	C.Proxy
	name     string
	calls    atomic.Int32
	ok       atomic.Int32
	finished atomic.Int32
}

func (p *delayHealthProxy) Name() string                      { return p.name }
func (p *delayHealthProxy) AliveForTestUrl(string) bool       { return true }
func (p *delayHealthProxy) LastDelayForTestUrl(string) uint16 { return 100 }
func (p *delayHealthProxy) URLTest(ctx context.Context, _ string, _ utils.IntRanges[uint16]) (uint16, error) {
	p.calls.Add(1)
	defer p.finished.Add(1)
	select {
	case <-ctx.Done():
		// 模拟 URLTest 返回前释放连接和写入失败历史的工作。
		time.Sleep(time.Millisecond)
		return 0, ctx.Err()
	case <-time.After(100 * time.Millisecond):
		p.ok.Add(1)
		return 100, nil
	}
}

func delayHealthGroup(t *testing.T, nodes []C.Proxy, url string, timeout uint, status utils.IntRanges[uint16]) *provider.CompatibleProvider {
	t.Helper()
	hc := provider.NewHealthCheck(nodes, url, timeout, 0, false, status)
	group, err := provider.NewCompatibleProvider("test", nodes, hc)
	if err != nil {
		t.Fatal(err)
	}
	return group
}

func TestNodeDelaySharedHealthChecks(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		nodes := make([]C.Proxy, 66)
		for i := range nodes {
			nodes[i] = &delayHealthProxy{name: fmt.Sprint(i)}
		}
		var wg sync.WaitGroup
		for range 2 {
			group := delayHealthGroup(t, nodes, "https://example.test/", 5000, nil)
			defer group.Close()
			wg.Go(group.HealthCheck)
		}
		wg.Wait()
		for _, node := range nodes {
			p := node.(*delayHealthProxy)
			if p.calls.Load() != 1 || p.ok.Load() != 1 {
				t.Fatalf("node %s calls=%d successful=%d", p.name, p.calls.Load(), p.ok.Load())
			}
		}
	})
}

// 测试通过回环 SOCKS5 代理访问 HTTP 目标。开启统一延迟后，
// 两组共用一次探测，只发送两个 HEAD 请求。手动测速另发两个 HEAD 请求。
func TestNodeDelayHealthOnLoopback(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	var requests atomic.Int32
	release := make(chan struct{})
	start := sync.OnceFunc(func() { close(release) })
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Errorf("unexpected %s", r.Method)
		}
		requests.Add(1)
		<-release
		w.WriteHeader(http.StatusNoContent)
	}))
	defer target.Close()
	defer start()
	cfg := fmt.Sprintf("unified-delay: true\nproxies:\n  - {name: Local, type: socks5, server: 127.0.0.1, port: %d}\n"+
		"proxy-groups:\n  - {name: Fast, type: url-test, proxies: [Local], url: '%s'}\n"+
		"  - {name: Backup, type: fallback, proxies: [Local], url: '%s'}\nrules: ['MATCH,Fast']\n",
		upstream.Port, target.URL, target.URL)
	engine := featureEngine(t, cfg)
	var wg sync.WaitGroup
	for _, name := range []string{"Fast", "Backup"} {
		wg.Go(engine.current.Providers[name].HealthCheck)
	}
	// 等两组进入同一轮检查，再允许本地目标立即回复。
	time.AfterFunc(100*time.Millisecond, start)
	wg.Wait()
	if n := requests.Load(); n != 2 || len(allProxies()["Local"].DelayHistory()) != 1 {
		t.Fatalf("两组后台检查的 HEAD 数=%d，历史=%v", n, allProxies()["Local"].DelayHistory())
	}
	reply := featureCall(t, engine, "core.delay", map[string]any{"name": "Local", "url": target.URL, "timeout": 5000})
	if !reply.OK || requests.Load() != 4 {
		t.Fatalf("手动测速未独立执行: requests=%d error=%v", requests.Load(), reply.Error)
	}
}

func TestNodeDelayHealthTimeoutJoinsResult(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := &delayHealthProxy{name: "slow"}
		group := delayHealthGroup(t, []C.Proxy{p}, "https://example.test/", 20, nil)
		defer group.Close()
		group.HealthCheck()
		if p.calls.Load() != 1 || p.ok.Load() != 0 || p.finished.Load() != 1 {
			t.Fatal("健康检查在节点超时结果写入前就返回了")
		}
	})
}

func TestNodeDelayHealthIsolation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const url = "https://example.test/"
		p, another := &delayHealthProxy{name: "A"}, &delayHealthProxy{name: "A"}
		status, err := utils.NewUnsignedRanges[uint16]("204")
		if err != nil {
			t.Fatal(err)
		}
		nodes := []C.Proxy{p}
		checks := []*provider.CompatibleProvider{
			delayHealthGroup(t, nodes, url, 5000, nil),
			delayHealthGroup(t, nodes, url, 5000, nil),
			delayHealthGroup(t, nodes, url+"other", 5000, nil),
			delayHealthGroup(t, nodes, url, 4000, nil),
			delayHealthGroup(t, nodes, url, 5000, status),
			delayHealthGroup(t, []C.Proxy{another}, url, 5000, nil),
		}
		var wg sync.WaitGroup
		for _, group := range checks {
			wg.Go(group.HealthCheck)
		}
		synctest.Wait()
		_ = checks[0].Close()
		wg.Wait()
		for _, group := range checks[1:] {
			_ = group.Close()
		}
		if p.calls.Load() != 4 || p.ok.Load() != 4 || another.ok.Load() != 1 {
			t.Fatalf("条件隔离或独立取消失败: %d/%d %d", p.ok.Load(), p.calls.Load(), another.ok.Load())
		}
		fresh := delayHealthGroup(t, nodes, url, 5000, nil)
		defer fresh.Close()
		fresh.HealthCheck()
		if p.ok.Load() != 5 {
			t.Fatal("新一轮检查错误地复用了已完成的结果")
		}
	})
}
