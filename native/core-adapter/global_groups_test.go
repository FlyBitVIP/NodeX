package coreadapter

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// 故障只拒绝新建连接，已接受的连接继续转发；按真实目标端口记数，
// 避免原生健康检查的后台流量被误计为负载均衡命中了两个业务上游。
type globalSocksFixture struct {
	port   int
	fail   atomic.Bool
	delay  atomic.Int64
	mu     sync.Mutex
	counts map[int]int
}

// unified-delay 排除握手耗时，
// 因此 URLTest 测试在转发载荷上模拟网络延迟。
type globalDelayReader struct {
	io.Reader
	fixture *globalSocksFixture
}

func (r globalDelayReader) Read(buffer []byte) (int, error) {
	n, err := r.Reader.Read(buffer)
	if n > 0 {
		time.Sleep(time.Duration(r.fixture.delay.Load()))
	}
	return n, err
}

func (s *globalSocksFixture) count(port int) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.counts[port]
}

func startGlobalSocksFixture(t *testing.T) *globalSocksFixture {
	return startMappedSocksFixture(t, nil)
}

func startMappedSocksFixture(t *testing.T, hosts map[string]string) *globalSocksFixture {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	s := &globalSocksFixture{port: listener.Addr().(*net.TCPAddr).Port, counts: map[int]int{}}
	go func() {
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer client.Close()
				if s.fail.Load() {
					return
				}
				time.Sleep(time.Duration(s.delay.Load()))
				reader := bufio.NewReader(client)
				header := make([]byte, 2)
				if _, err := io.ReadFull(reader, header); err != nil {
					return
				}
				methods := make([]byte, int(header[1]))
				if _, err := io.ReadFull(reader, methods); err != nil {
					return
				}
				_, _ = client.Write([]byte{5, 0})
				request := make([]byte, 4)
				if _, err := io.ReadFull(reader, request); err != nil || request[1] != 1 {
					return
				}
				var host string
				switch request[3] {
				case 1, 4:
					size := net.IPv4len
					if request[3] == 4 {
						size = net.IPv6len
					}
					address := make([]byte, size)
					if _, err := io.ReadFull(reader, address); err != nil {
						return
					}
					host = net.IP(address).String()
				case 3:
					length, err := reader.ReadByte()
					if err != nil {
						return
					}
					address := make([]byte, int(length))
					if _, err := io.ReadFull(reader, address); err != nil {
						return
					}
					host = string(address)
				default:
					return
				}
				portData := make([]byte, 2)
				if _, err := io.ReadFull(reader, portData); err != nil {
					return
				}
				port := int(binary.BigEndian.Uint16(portData))
				if mapped, ok := hosts[host]; ok {
					host = mapped
				}
				remote, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(port)), time.Second)
				if err != nil {
					return
				}
				defer remote.Close()
				s.mu.Lock()
				s.counts[port]++
				s.mu.Unlock()
				_, _ = client.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0})
				go func() { _, _ = io.Copy(remote, globalDelayReader{Reader: reader, fixture: s}) }()
				_, _ = io.Copy(client, globalDelayReader{Reader: remote, fixture: s})
			}()
		}
	}()
	return s
}

func globalGroupNow(t *testing.T, name string) string {
	t.Helper()
	proxy := allProxies()[name]
	if proxy == nil {
		t.Fatalf("缺少真实策略组 %s", name)
	}
	return proxy.Adapter().(interface{ Now() string }).Now()
}

func assertGlobalAutomaticUnfixed(t *testing.T) {
	t.Helper()
	for _, name := range []string{"Auto", "Fallback"} {
		var data struct {
			Fixed string `json:"fixed"`
		}
		raw, err := allProxies()[name].Adapter().MarshalJSON()
		if err != nil || json.Unmarshal(raw, &data) != nil || data.Fixed != "" {
			t.Fatalf("全局选组错误地固定自动组 %s：%s %v", name, raw, err)
		}
		if _, exists := restorableSelections()[name]; exists {
			t.Fatalf("把自动组 %s 的 Now 当作手动选择持久化", name)
		}
	}
}

func TestGlobalSubscriptionGroupsKeepNativeAutomaticFallbackAndBalance(t *testing.T) {
	a, b := startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	a.delay.Store(int64(5 * time.Millisecond))
	b.delay.Store(int64(30 * time.Millisecond))
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer health.Close()
	echo := startEcho(t)
	e := featureEngine(t, fmt.Sprintf(`proxies:
  - {name: A, type: socks5, server: 127.0.0.1, port: %d}
  - {name: B, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: Manual, type: select, proxies: [A, B]}
  - {name: Auto, type: url-test, url: '%s', tolerance: 0, proxies: [A, B]}
  - {name: Fallback, type: fallback, url: '%s', proxies: [A, B]}
  - {name: Balance, type: load-balance, strategy: round-robin, url: '%s', proxies: [A, B]}
rules: ['MATCH,Manual']
`, a.port, b.port, health.URL, health.URL, health.URL))
	generation, core := e.generation, e.current
	call := func(method string, payload any) {
		t.Helper()
		up, down := statistic.DefaultManager.Total()
		upBase, downBase := e.upBase, e.downBase
		if reply := featureCall(t, e, method, payload); !reply.OK {
			t.Fatalf("全局选组失败：%s %+v", method, reply.Error)
		}
		afterUp, afterDown := statistic.DefaultManager.Total()
		if e.current != core || e.generation != generation || e.upBase != upBase || e.downBase != downBase || afterUp < up || afterDown < down {
			t.Fatal("切模式/分组重建核心或清空业务统计")
		}
		assertGlobalAutomaticUnfixed(t)
	}
	selectGlobal := func(group string) {
		t.Helper()
		call("core.select", map[string]string{"group": "GLOBAL", "name": group})
		if globalGroupNow(t, "GLOBAL") != group {
			t.Fatalf("GLOBAL 未选择原订阅组 %s", group)
		}
	}
	checkHealth := func(name string, wantHealthy bool) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, err := allProxies()[name].URLTest(ctx, health.URL, nil)
		if (err == nil) != wantHealthy || allProxies()[name].AliveForTestUrl(health.URL) != wantHealthy {
			t.Fatalf("真实 HTTP204 健康检测状态不符：%s healthy=%v err=%v", name, wantHealthy, err)
		}
	}
	newEcho := func(node string) net.Conn {
		t.Helper()
		beforeA, beforeB := a.count(echo.Port), b.count(echo.Port)
		conn := connectSocks(t, echo, e.port)
		assertEcho(t, conn, "global-group-"+node)
		if node == "A" && (a.count(echo.Port) != beforeA+1 || b.count(echo.Port) != beforeB) || node == "B" && (b.count(echo.Port) != beforeB+1 || a.count(echo.Port) != beforeA) {
			conn.Close()
			t.Fatalf("全局新连接未经过期望节点 %s", node)
		}
		return conn
	}
	checkHealth("A", true)
	checkHealth("B", true)
	selectGlobal("Manual")
	call("core.mode", map[string]string{"mode": "global"})
	manualA := newEcho("A")
	defer manualA.Close()
	call("core.select", map[string]string{"group": "Manual", "name": "B"})
	assertModeConnectionClosed(t, manualA)
	manualB := newEcho("B")
	defer manualB.Close()

	selectGlobal("Auto")
	assertModeConnectionClosed(t, manualB)
	if globalGroupNow(t, "Auto") != "A" || allProxies()["A"].LastDelayForTestUrl(health.URL) >= allProxies()["B"].LastDelayForTestUrl(health.URL) {
		t.Fatalf("自动选择未使用实际较低延迟节点：now=%s A=%d B=%d", globalGroupNow(t, "Auto"), allProxies()["A"].LastDelayForTestUrl(health.URL), allProxies()["B"].LastDelayForTestUrl(health.URL))
	}
	auto := newEcho("A")
	defer auto.Close()
	// 健康检查失败后，自动组应自行重新选择出口。
	a.fail.Store(true)
	checkHealth("A", false)
	checkHealth("B", true)
	// URLTest 缓存上次选择 10 秒，缓存过期后重新择优。
	deadline := time.Now().Add(12 * time.Second)
	for globalGroupNow(t, "Auto") != "B" && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if globalGroupNow(t, "Auto") != "B" {
		t.Fatal("自动组在真实健康检测失败后未切换存活节点")
	}
	newEcho("B").Close()
	assertEcho(t, auto, "auto-failure-preserves-established-A")
	a.fail.Store(false)
	a.delay.Store(int64(60 * time.Millisecond))
	b.delay.Store(int64(5 * time.Millisecond))
	checkHealth("A", true)
	checkHealth("B", true)
	if globalGroupNow(t, "Auto") != "B" || allProxies()["A"].LastDelayForTestUrl(health.URL) <= allProxies()["B"].LastDelayForTestUrl(health.URL) {
		t.Fatal("自动选择恢复后没有保留实际更快节点")
	}

	selectGlobal("Fallback")
	assertModeConnectionClosed(t, auto)
	fallback := newEcho("A")
	defer fallback.Close()
	a.fail.Store(true)
	checkHealth("A", false)
	if globalGroupNow(t, "Fallback") != "B" {
		t.Fatal("故障转移未选择下一存活节点")
	}
	newEcho("B").Close()
	assertEcho(t, fallback, "fallback-preserves-established-A")
	a.fail.Store(false)
	checkHealth("A", true)
	if globalGroupNow(t, "Fallback") != "A" {
		t.Fatal("首选节点恢复后故障转移没有恢复优先级")
	}
	newEcho("A").Close()
	a.delay.Store(0)
	selectGlobal("Balance")
	assertModeConnectionClosed(t, fallback)
	beforeA, beforeB := a.count(echo.Port), b.count(echo.Port)
	for attempt := 0; attempt < 6; attempt++ {
		conn := connectSocks(t, echo, e.port)
		assertEcho(t, conn, "real-round-robin")
		conn.Close()
	}
	if a.count(echo.Port)-beforeA != 3 || b.count(echo.Port)-beforeB != 3 {
		t.Fatalf("真实轮询没有均匀经过两个上游：A=%d B=%d", a.count(echo.Port)-beforeA, b.count(echo.Port)-beforeB)
	}
	balanced := connectSocks(t, echo, e.port)
	defer balanced.Close()
	assertEcho(t, balanced, "balance-before-mode-switch")
	call("core.mode", map[string]string{"mode": "rule"})
	if globalGroupNow(t, "Manual") != "B" {
		t.Fatal("切回规则模式丢失原订阅组选择")
	}
	newEcho("B").Close()
	assertModeConnectionClosed(t, balanced)
	assertGlobalAutomaticUnfixed(t)
	if e.generation != generation || e.current != core || e.mode != "rule" {
		t.Fatal("全局分组操作改变内核运行实例")
	}
}

func TestCustomGlobalRejectsMissingSubscriptionGroupWithoutChangingRuntime(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	echo := startEcho(t)
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Manual, type: select, proxies: [A]}, {name: GLOBAL, type: select, proxies: [A]}]\nrules: ['MATCH,Manual']", upstream.Port))
	live := connectSocks(t, echo, e.port)
	defer live.Close()
	before := globalGroupNow(t, "GLOBAL")
	result := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "Manual"})
	if result.OK || globalGroupNow(t, "GLOBAL") != before || e.mode != "rule" || e.generation != 1 || allProxies()["Manual"].Type() != C.Selector {
		t.Fatal("自定义GLOBAL成员错误改变了原模式/选择/实例")
	}
	assertEcho(t, live, "custom-global-reject-preserves-current")
}

func TestGlobalRejectsDialerProxyCyclesBeforeChangingSelection(t *testing.T) {
	for _, chain := range []string{"direct-dialer", "nested-dialer"} {
		t.Run(chain, func(t *testing.T) {
			upstream, _ := startSocksUpstream(t)
			dialer := "GLOBAL"
			extra := ""
			if chain == "nested-dialer" {
				dialer = "Bridge"
				extra = fmt.Sprintf("  - {name: Bridge, type: socks5, server: 127.0.0.1, port: %d, dialer-proxy: GLOBAL}\n", upstream.Port)
			}
			e := featureEngine(t, fmt.Sprintf("proxies:\n  - {name: Safe, type: socks5, server: 127.0.0.1, port: %d}\n  - {name: Risk, type: socks5, server: 127.0.0.1, port: %d, dialer-proxy: %s}\n%sproxy-groups:\n  - {name: Manual, type: select, proxies: [Safe]}\n  - {name: Original, type: select, proxies: [Safe,Risk]}\nrules: ['MATCH,Manual']", upstream.Port, upstream.Port, dialer, extra))
			live := connectSocks(t, startEcho(t), e.port)
			defer live.Close()
			if result := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": "Manual"}); !result.OK {
				t.Fatal(result.Error)
			}
			generation, instance, before := e.generation, e.current, currentSelections()
			for _, target := range []string{"Original", "Risk"} {
				result := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": target})
				if result.OK || result.Error == nil || result.Error.Code != "GLOBAL_GROUP_CYCLE" {
					t.Fatalf("未在选择前拒绝拨号回环：%s %+v", target, result)
				}
				if e.generation != generation || e.current != instance || e.mode != "rule" || globalGroupNow(t, "GLOBAL") != before["GLOBAL"] || globalGroupNow(t, "Original") != before["Original"] {
					t.Fatal("回环拒绝改变了原实例/模式/组选择")
				}
				assertEcho(t, live, "dialer-cycle-reject-keeps-live")
			}
			// DIRECT 和原策略组可在运行中切换。
			for _, target := range []string{"DIRECT", "Manual"} {
				result := featureCall(t, e, "core.select", map[string]string{"group": "GLOBAL", "name": target})
				if !result.OK || globalGroupNow(t, "GLOBAL") != target || e.generation != generation {
					t.Fatalf("合法全局目标被拒绝：%s %+v", target, result)
				}
			}
			assertEcho(t, live, "safe-targets-preserve-existing")
		})
	}
}
