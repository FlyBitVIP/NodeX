package coreadapter

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
)

func TestIncrementalSnapshotInvalidationAndCounts(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	httpTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer httpTarget.Close()
	config := fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [DIRECT, A]}]\nrules: ['MATCH,Pick']\n", upstream.Port)
	e := featureEngine(t, config)
	read := func(known string) Snapshot {
		t.Helper()
		v, err := e.invoke("core.snapshot", fmt.Sprintf(`{"knownTopologyVersion":%q,"omitConnections":true}`, known))
		if err != nil {
			t.Fatal(err)
		}
		return v.(Snapshot)
	}
	first := read("")
	if first.TopologyVersion == "" || first.TopologyUnchanged || len(first.Nodes) == 0 || len(first.Groups) == 0 {
		t.Fatal("初始快照不完整")
	}
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	assertEcho(t, conn, "increment")
	second := read(first.TopologyVersion)
	if !second.TopologyUnchanged || len(second.Nodes) > 0 || len(second.Groups) > 0 || len(second.Connections) > 0 || second.RecordCounts.TCP < 1 || second.RecordCounts.Requests < 1 {
		t.Fatalf("省略明细后未保留统计或未复用拓扑 %+v", second)
	}
	full, err := e.invoke("core.snapshot", "{}")
	if err != nil || len(full.(Snapshot).Connections) == 0 || !reflect.DeepEqual(full.(Snapshot).Nodes, first.Nodes) {
		t.Fatalf("原完整接口返回错误 %v", err)
	}
	if _, err := e.invoke("core.select", `{"group":"Pick","name":"A","selectionOnly":true}`); err != nil {
		t.Fatal(err)
	}
	selected := read(second.TopologyVersion)
	if selected.TopologyUnchanged || selected.TopologyVersion == second.TopologyVersion || !selected.Nodes[0].Selected || first.Nodes[0].Selected {
		t.Fatal("选择未刷新或原快照被改写")
	}
	if r := featureCall(t, e, "core.delay", map[string]any{"name": "A", "url": httpTarget.URL, "timeout": 2000}); !r.OK {
		t.Fatal(r.Error)
	}
	measured := read(selected.TopologyVersion)
	if measured.TopologyUnchanged || reflect.DeepEqual(measured.Nodes[0].History, selected.Nodes[0].History) {
		t.Fatal("未检测到延迟历史变化")
	}
	if r := featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "feature", ProfileID: "other", SwitchProfile: true, RefreshRevision: "feature", HotReloadOnly: true}); !r.OK {
		t.Fatal(r.Error)
	}
	switched := read(measured.TopologyVersion)
	if switched.TopologyUnchanged || switched.ProfileID != "other" || switched.Generation != measured.Generation {
		t.Fatal("同版本热切换错误地命中了上一订阅缓存")
	}
}

func TestIncrementalSnapshotProviderReplacementWithSameNames(t *testing.T) {
	var changed atomic.Bool
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		kind := "socks5"
		if changed.Load() {
			kind = "http"
		}
		fmt.Fprintf(w, "proxies: [{name: Same, type: %s, server: 127.0.0.1, port: 1080}]\n", kind)
	}))
	defer provider.Close()
	// 刷新请求只访问本地的 HTTP 服务器，不能经由待验证的占位节点转发。
	e := featureEngine(t, fmt.Sprintf("proxy-providers: {remote: {type: http, url: '%s', interval: 0, proxy: DIRECT}}\nproxy-groups: [{name: Pick, type: select, use: [remote]}]\nrules: ['MATCH,DIRECT']\n", provider.URL))
	value, err := e.invoke("core.snapshot", "{}")
	if err != nil {
		t.Fatal(err)
	}
	before := value.(Snapshot)
	changed.Store(true)
	if r := featureCall(t, e, "resources.update", map[string]string{"id": "proxy:remote"}); !r.OK {
		t.Fatal(r.Error)
	}
	value, err = e.invoke("core.snapshot", fmt.Sprintf(`{"knownTopologyVersion":%q}`, before.TopologyVersion))
	if err != nil {
		t.Fatal(err)
	}
	after := value.(Snapshot)
	if after.TopologyUnchanged || len(after.Nodes) != 1 || after.Nodes[0].Type == before.Nodes[0].Type {
		t.Fatalf("同名节点热更新未刷新 %v", after.Nodes)
	}
	for _, group := range after.Groups {
		if group.Name == "Pick" && len(group.Members) == 1 && group.Members[0].Type == after.Nodes[0].Type {
			return
		}
	}
	t.Fatal("未同时刷新组成员协议")
}

// 同时切换和编码旧快照，验证缓存切片不会被后续命令改写。
func TestSnapshotConcurrentMarshalAndSwitch(t *testing.T) {
	e := featureEngine(t, "proxy-groups: [{name: Pick, type: select, proxies: [DIRECT,REJECT]}]\nrules: ['MATCH,Pick']\n")
	var workers sync.WaitGroup
	for i := range 4 {
		workers.Go(func() {
			for j := range 150 {
				if i == 0 {
					_, err := e.invoke("core.select", fmt.Sprintf(`{"group":"Pick","name":%q,"selectionOnly":true}`, []string{"DIRECT", "REJECT"}[j%2]))
					if err != nil {
						t.Error(err)
						return
					}
				} else {
					value, err := e.invoke("core.snapshot", "{}")
					if err != nil {
						t.Error(err)
						return
					}
					if _, err = json.Marshal(value); err != nil {
						t.Error(err)
						return
					}
				}
			}
		})
	}
	workers.Wait()
}

func BenchmarkSnapshotPolling(b *testing.B) {
	previous := activeProxyIndex.Load()
	defer activeProxyIndex.Store(previous)
	publishProxyIndex(snapshotGroupFixture(b, 512), nil)
	e := NewEngine()
	e.state = "running"
	e.mu.Lock()
	defer e.mu.Unlock()
	version := e.snapshotLocked().TopologyVersion
	for _, item := range []struct {
		name    string
		options snapshotOptions
	}{
		{"full", snapshotOptions{}}, {"incremental", snapshotOptions{KnownTopologyVersion: version, OmitConnections: true}},
	} {
		b.Run(item.name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				data, err := json.Marshal(e.snapshotWithOptionsLocked(item.options))
				if err != nil {
					b.Fatal(err)
				}
				b.ReportMetric(float64(len(data)), "bytes/response")
			}
		})
	}
}
