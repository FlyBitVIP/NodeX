package coreadapter

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/provider"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// 受控 HTTP CONNECT 节点与 SOCKS 节点使用相同的真实探测目标，验证选择
// 只作用于本次 DialContext，不需要更改活动模式或临时写入全局 selector。
func egressHTTPProxy(t *testing.T) (int, *atomic.Int32) {
	return egressHTTPProxyWithTarget(t, func(address string) string { return address })
}

func egressHTTPProxyWithTarget(t *testing.T, target func(string) string) (int, *atomic.Int32) {
	t.Helper()
	accepted := &atomic.Int32{}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		address := target(r.Host)
		if address == "" {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		remote, err := net.DialTimeout("tcp", address, time.Second)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer remote.Close()
		client, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		accepted.Add(1)
		_, _ = rw.WriteString("HTTP/1.1 200 Connection established\r\n\r\n")
		_ = rw.Flush()
		go func() { _, _ = io.Copy(remote, rw) }()
		_, _ = io.Copy(client, remote)
	}))
	t.Cleanup(proxy.Close)
	return proxy.Listener.Addr().(*net.TCPAddr).Port, accepted
}

func egressLocalEndpoints(t *testing.T, beforeEcho func()) (string, string) {
	t.Helper()
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/metadata/") {
			_, _ = io.WriteString(w, `{"ip":"8.8.4.4","isp":{"org":"Observed provider"},"risk":{"risk_score":42}}`)
			return
		}
		if beforeEcho != nil {
			beforeEcho()
		}
		_, _ = io.WriteString(w, "8.8.4.4\n")
	}))
	t.Cleanup(target.Close)
	return target.URL + "/ip", target.URL + "/metadata/"
}

func TestExplicitEgressTargetUsesSelectedSOCKSAndHTTPWithoutChangingRules(t *testing.T) {
	for _, kind := range []string{"socks5", "http"} {
		for _, rule := range []string{"DIRECT", "REJECT"} {
			t.Run(kind+"/"+rule, func(t *testing.T) {
				var port int
				var accepted *atomic.Int32
				if kind == "socks5" {
					address, count := startSocksUpstream(t)
					port, accepted = address.Port, count
				} else {
					port, accepted = egressHTTPProxy(t)
				}
				endpoint, metadata := egressLocalEndpoints(t, nil)
				echo := startEcho(t)
				e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: %s, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A,DIRECT]}]\nrules: ['DST-PORT,%d,DIRECT', 'MATCH,%s']", kind, port, echo.Port, rule))
				featureCall(t, e, "core.select", map[string]any{"group": "GLOBAL", "name": "A"})
				generation := e.generation
				for _, mode := range []string{"rule", "global", "direct"} {
					featureCall(t, e, "core.mode", map[string]any{"mode": mode})
					// 在当前模式下建立实际业务连接，验证出口探测本身不打断它。
					connection := connectSocks(t, echo, e.port)
					defer connection.Close()
					assertFirstEchoAccounted(t, connection, "established-"+mode)
					selections := currentSelections()
					history := allProxies()["A"].DelayHistory()
					up, down := statistic.DefaultManager.Total()
					before := accepted.Load()
					target := "Pick"
					if mode == "global" {
						target = "GLOBAL"
					}
					// 界面残留的 Pick 不影响直连检测，流量始终经 DIRECT 发送。
					value, err := e.egressAt(fmt.Sprintf(`{"group":%q}`, target), endpoint, metadata)
					if err != nil {
						t.Fatal(err)
					}
					result := value.(EgressResult)
					expectedDials := int32(2)
					if mode == "direct" {
						expectedDials = 0
					}
					if result.Status != "ok" || result.IP != "8.8.4.4" || result.Organization != "Observed provider" || result.RiskScore == nil || *result.RiskScore != 42 || accepted.Load()-before != expectedDials {
						t.Fatalf("显式出口/元信息没有使用同一目标：mode=%s value=%+v dials=%d", mode, result, accepted.Load()-before)
					}
					if result.Kind == "direct" != (mode == "direct") {
						t.Fatalf("出口类型不真实：%+v", result)
					}
					afterUp, afterDown := statistic.DefaultManager.Total()
					if e.generation != generation || e.mode != mode || !reflect.DeepEqual(currentSelections(), selections) || !reflect.DeepEqual(allProxies()["A"].DelayHistory(), history) || up != afterUp || down != afterDown {
						t.Fatal("出口探测改变了活动代次/模式/选择/健康历史/业务统计")
					}
					assertEcho(t, connection, "preserved-"+mode)
				}
			})
		}
	}
}

func TestEgressTargetDependencyKeyIgnoresUnrelatedSelectionButKeepsNestedAndMode(t *testing.T) {
	a, _ := startSocksUpstream(t)
	b, _ := startSocksUpstream(t)
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}, {name: B, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Inner, type: select, proxies: [A,B]}, {name: Pick, type: select, proxies: [Inner,DIRECT]}, {name: Unrelated, type: select, proxies: [A,B]}]\nrules: ['MATCH,DIRECT']", a.Port, b.Port))
	key := e.egressKeyLocked("Pick")
	direct := e.egressKeyLocked("DIRECT")
	featureCall(t, e, "core.select", map[string]any{"group": "Unrelated", "name": "B"})
	if e.egressKeyLocked("Pick") != key || e.egressKeyLocked("DIRECT") != direct {
		t.Fatal("无关组影响显式目标缓存")
	}
	featureCall(t, e, "core.select", map[string]any{"group": "Inner", "name": "B"})
	if e.egressKeyLocked("Pick") == key || e.egressKeyLocked("DIRECT") != direct {
		t.Fatal("相关嵌套链未失效或污染直连缓存")
	}
	key = e.egressKeyLocked("Pick")
	featureCall(t, e, "core.mode", map[string]any{"mode": "global"})
	if e.egressKeyLocked("Pick") == key {
		t.Fatal("模式改变未隔离缓存")
	}
}

func TestEgressPendingTargetDiscardsRelatedChangeButAcceptsUnrelatedChange(t *testing.T) {
	for _, changed := range []string{"Unrelated", "Inner", "mode"} {
		t.Run(changed, func(t *testing.T) {
			a, _ := startSocksUpstream(t)
			b, _ := startSocksUpstream(t)
			e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}, {name: B, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Inner, type: select, proxies: [A,B]}, {name: Pick, type: select, proxies: [Inner,DIRECT]}, {name: Unrelated, type: select, proxies: [A,B]}]\nrules: ['MATCH,REJECT']", a.Port, b.Port))
			entered, release := make(chan struct{}), make(chan struct{})
			endpoint, metadata := egressLocalEndpoints(t, func() { close(entered); <-release })
			done := make(chan error, 1)
			go func() { _, err := e.egressAt(`{"group":"Pick"}`, endpoint, metadata); done <- err }()
			select {
			case <-entered:
			case <-time.After(2 * time.Second):
				close(release)
				t.Fatal("未进入真实SOCKS/HTTP探测")
			}
			if changed == "mode" {
				featureCall(t, e, "core.mode", map[string]any{"mode": "direct"})
			} else {
				featureCall(t, e, "core.select", map[string]any{"group": changed, "name": "B"})
			}
			close(release)
			err := <-done
			if changed == "Unrelated" && err != nil {
				t.Fatalf("无关选择误丢有效结果：%v", err)
			}
			if changed != "Unrelated" {
				if failure, ok := err.(*APIError); !ok || failure.Code != "STALE_OPERATION" {
					t.Fatalf("相关变更未丢迟到结果：%v", err)
				}
			}
		})
	}
}

func TestRiskMetadataKeepsProviderScoresAcrossRange(t *testing.T) {
	for _, score := range []int{0, 15, 25, 30, 85, 90, 100} {
		body, _ := json.Marshal(map[string]any{"ip": "8.8.4.4", "risk": map[string]any{"risk_score": score, "is_datacenter": true}})
		value, err := parseEgressMetadata(body, "8.8.4.4")
		if err != nil || value.RiskScore == nil || *value.RiskScore != score {
			t.Fatalf("风险分值被默认/改算：score=%d value=%+v err=%v", score, value, err)
		}
	}
}

func TestEgressLoadBalanceTracksEveryMemberDespiteEmptyNow(t *testing.T) {
	a, _ := startSocksUpstream(t)
	b, _ := startSocksUpstream(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer health.Close()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}, {name: B, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Inner, type: select, proxies: [A,B]}, {name: Unrelated, type: select, proxies: [A,B]}, {name: Balance, type: load-balance, strategy: round-robin, url: '%s', proxies: [Inner,A]}]\nrules: ['MATCH,DIRECT']", a.Port, b.Port, health.URL))
	key := e.egressKeyLocked("Balance")
	featureCall(t, e, "core.select", map[string]any{"group": "Unrelated", "name": "B"})
	if e.egressKeyLocked("Balance") != key {
		t.Fatal("均衡目标的缓存受无关组变化影响")
	}
	featureCall(t, e, "core.select", map[string]any{"group": "Inner", "name": "B"})
	if e.egressKeyLocked("Balance") == key {
		t.Fatal("LoadBalance.Now为空导致相关成员选择未进入依赖指纹")
	}
}

func TestEgressSameAddressProxyReplacementInvalidatesCacheAndPendingResult(t *testing.T) {
	for _, scenario := range []string{"cached", "pending"} {
		t.Run(scenario, func(t *testing.T) {
			upstream, _ := startSocksUpstream(t)
			e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,DIRECT']", upstream.Port))
			echo := connectSocks(t, startEcho(t), e.port)
			defer echo.Close()
			generation, selections := e.generation, currentSelections()
			original := maps.Clone(allProxies())
			providers := tunnel.Providers()
			replacement, err := adapter.ParseProxy(map[string]any{"name": "A", "type": "socks5", "server": "127.0.0.1", "port": upstream.Port})
			if err != nil {
				t.Fatal(err)
			}
			// AllProxies 合并静态节点和 provider 成员。同名节点 A 需在两处同步替换，
			// 否则兼容 provider 中的旧实例会覆盖新的静态节点。
			members := slices.Clone(providers[provider.ReservedName].Proxies())
			for index, member := range members {
				if member.Name() == "A" {
					members[index] = replacement
				}
			}
			updatedProvider, err := provider.NewCompatibleProvider(provider.ReservedName, members, provider.NewHealthCheck(members, "", 5000, 0, true, nil))
			if err != nil {
				_ = replacement.Close()
				t.Fatal(err)
			}
			t.Cleanup(func() {
				tunnel.UpdateProxies(original, providers)
				publishProxyIndex(original, providers)
				_ = updatedProvider.Close()
				_ = replacement.Close()
			})
			if replacement == original["A"] || replacement.Name() != original["A"].Name() || replacement.Addr() != original["A"].Addr() || replacement.Type() != original["A"].Type() {
				t.Fatal("没有建立同名、同地址、同类型的新代理实例")
			}
			key := e.egressKeyLocked("A")
			replace := func() {
				next := maps.Clone(original)
				next["A"] = replacement
				updatedProviders := maps.Clone(providers)
				updatedProviders[provider.ReservedName] = updatedProvider
				tunnel.UpdateProxies(next, updatedProviders)
				publishProxyIndex(next, updatedProviders)
				if allProxies()["A"] != replacement {
					t.Fatal("fixture没有真实发布替换后的代理实例")
				}
				if e.egressKeyLocked("A") == key {
					t.Fatal("同地址实例替换没有使出口依赖指纹失效")
				}
			}
			if scenario == "cached" {
				e.mu.Lock()
				e.egressCache = map[string]egressCacheEntry{key: {checked: time.Now(), result: EgressResult{Status: "ok", Mode: "rule", Kind: "proxy", IP: "192.0.2.99"}}}
				e.mu.Unlock()
				replace()
				endpoint, metadata := egressLocalEndpoints(t, nil)
				value, err := e.egressAt(`{"group":"A"}`, endpoint, metadata)
				if err != nil {
					t.Fatal(err)
				}
				result := value.(EgressResult)
				if result.Status != "ok" || result.Cached || result.IP != "8.8.4.4" {
					t.Fatalf("新实例复用了旧对象出口缓存：%+v", result)
				}
			} else {
				entered, release := make(chan struct{}), make(chan struct{})
				endpoint, metadata := egressLocalEndpoints(t, func() { close(entered); <-release })
				defer func() {
					select {
					case <-release:
					default:
						close(release)
					}
				}()
				done := make(chan error, 1)
				go func() { _, err := e.egressAt(`{"group":"A"}`, endpoint, metadata); done <- err }()
				select {
				case <-entered:
				case <-time.After(2 * time.Second):
					close(release)
					t.Fatal("旧实例没有进入真实出口探测")
				}
				replace()
				close(release)
				if err := <-done; err == nil {
					t.Fatal("新同地址实例接受了旧实例迟到结果")
				} else if failure, ok := err.(*APIError); !ok || failure.Code != "STALE_OPERATION" {
					t.Fatalf("没有准确拒绝旧实例结果：%v", err)
				}
			}
			if e.generation != generation || !reflect.DeepEqual(currentSelections(), selections) {
				t.Fatal("仅核验对象替换时改变了运行代次或选择")
			}
			assertEcho(t, echo, "same-address-"+scenario)
		})
	}
}
