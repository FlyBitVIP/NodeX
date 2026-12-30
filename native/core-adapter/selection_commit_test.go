package coreadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSelectRejectsSameRevisionAcrossInstancesProfilesAndGenerations(t *testing.T) {
	config := "proxy-groups: [{name: Pick, type: select, proxies: [DIRECT,REJECT]}]\nrules: ['MATCH,Pick']\n"
	e := featureEngine(t, config)
	if r := featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "feature", ProfileID: "current-profile", RefreshRevision: "feature", SwitchProfile: true, HotReloadOnly: true}); !r.OK {
		t.Fatal(r.Error)
	}
	for key, wrong := range map[string]any{"expectedInstanceId": "other", "expectedProfileId": "old", "expectedGeneration": 0} {
		reply := featureCall(t, e, "core.select", map[string]any{"group": "Pick", "name": "REJECT", "expectedRevision": "feature", key: wrong})
		if reply.OK || reply.Error.Code != "PROFILE_CHANGED" || globalGroupNow(t, "Pick") != "DIRECT" {
			t.Fatalf("身份不符仍可切换 %s %+v", key, reply)
		}
	}
	reply := featureCall(t, e, "core.select", map[string]any{"group": "Pick", "name": "REJECT", "expectedRevision": "feature", "expectedInstanceId": e.instanceID, "expectedProfileId": "current-profile", "expectedGeneration": e.generation})
	if !reply.OK || globalGroupNow(t, "Pick") != "REJECT" {
		t.Fatalf("正确身份不能切换 %+v", reply)
	}
}

func TestRouteModeGenerationFenceAndOfflineCompatibility(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	initial := e.generation
	for _, stale := range []uint64{0, initial + 1} {
		reply := featureCall(t, e, "core.mode", map[string]any{"mode": "global", "expectedGeneration": stale})
		if reply.OK || reply.Error == nil || reply.Error.Code != "PROFILE_CHANGED" || e.mode != "rule" {
			t.Fatalf("运行代次不符仍切换了模式 %+v", reply)
		}
	}
	for _, options := range []map[string]any{{"mode": "global", "expectedGeneration": initial}, {"mode": "rule"}} {
		if r := featureCall(t, e, "core.mode", options); !r.OK || e.mode != options["mode"] {
			t.Fatalf("有效代次或旧版调用失败 %+v", r.Error)
		}
	}
	if r := featureCall(t, e, "core.stop", nil); !r.OK {
		t.Fatal(r.Error)
	}
	if r := featureCall(t, e, "core.mode", map[string]any{"mode": "direct", "expectedGeneration": initial + 1, "expectStopped": true}); !r.OK || e.mode != "direct" {
		t.Fatalf("停核模式预选不应依赖运行代次 %+v", r.Error)
	}
}

// 使用实际 SOCKS 和 HTTP 探针阻塞复测，确认旧请求既不独占锁，也不能覆盖后续手选。
func TestFallbackRetestDoesNotBlockSnapshotOrOverwriteNewChoice(t *testing.T) {
	first, second, slow := startGlobalSocksFixture(t), startGlobalSocksFixture(t), startGlobalSocksFixture(t)
	var hold atomic.Bool
	entered, release := make(chan struct{}, 1), make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hold.Load() {
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer health.Close()
	defer resume()
	e := featureEngine(t, fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d},{name: B, type: socks5, server: 127.0.0.1, port: %d},{name: Slow, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pool, type: fallback, url: %q, interval: 0, proxies: [A,B,Slow]}]\nrules: ['MATCH,Pool']\n", first.port, second.port, slow.port, health.URL))
	slow.fail.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := allProxies()["Slow"].URLTest(ctx, health.URL, nil); err == nil {
		t.Fatal("准备失效目标失败")
	}
	slow.fail.Store(false)
	hold.Store(true)
	late := make(chan string, 1)
	go func() { late <- e.Invoke("core.select", `{"group":"Pool","name":"Slow"}`) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("未触发复测")
	}
	fast := make(chan error, 1)
	go func() {
		if _, err := e.invoke("core.snapshot", "{}"); err != nil {
			fast <- err
			return
		}
		_, err := e.invoke("core.select", `{"group":"Pool","name":"B"}`)
		fast <- err
	}()
	select {
	case err := <-fast:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("复测阻塞了其他命令")
	}
	resume()
	var result Reply
	if err := json.Unmarshal([]byte(<-late), &result); err != nil || result.OK || result.Error.Code != "PROFILE_CHANGED" || globalGroupNow(t, "Pool") != "B" {
		t.Fatalf("迟到复测应被忽略，实际 %+v %v", result, err)
	}
}

func TestRetirementLeavesReadLockAvailableButSerializesWriters(t *testing.T) {
	e := NewEngine()
	for range 100 {
		entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
		go func() {
			e.mu.Lock()
			defer e.mu.Unlock()
			e.finishRetirementLocked(func() { close(entered); <-release }, nil)
			close(finished)
		}()
		<-entered
		if !e.mu.TryLock() {
			close(release)
			t.Fatal("连接清理时不应持引擎锁")
		}
		e.mu.Unlock()
		writer := make(chan struct{})
		go func() {
			e.mu.Lock()
			defer e.mu.Unlock()
			e.waitForRetirementLocked()
			close(writer)
		}()
		select {
		case <-writer:
			close(release)
			t.Fatal("连接尚未清理完，写操作已越过屏障")
		default:
		}
		close(release)
		<-writer
		<-finished
	}
}

func TestRouteModeConfigMatchesNormalizedBytesAndFullSnapshot(t *testing.T) {
	e := featureEngine(t, "proxies: [{name: 'mode: rule', type: socks5, server: 127.0.0.1, port: 1080}]\nextra: {mode: rule}\ntext: |\n  mode: global\n  mode: rule\nrules: ['MATCH,DIRECT']\n")
	for _, mode := range []string{"global", "direct", "rule", "rule"} {
		want, hash, err := e.normalizeSettings(e.sourceConfig, mode, e.allowLAN, e.port, e.appliedSettings)
		if err != nil {
			t.Fatal(err)
		}
		value, err := e.invoke("core.mode", fmt.Sprintf(`{"mode":%q}`, mode))
		if err != nil {
			t.Fatal(err)
		}
		s := value.(Snapshot)
		if e.configHash != hash || !bytes.Equal(e.activeConfig, want) || s.Mode != mode || len(s.Nodes) != 1 || len(s.Groups) == 0 || s.TopologyUnchanged {
			t.Fatalf("模式 %s 与完整标准化或回执不一致", mode)
		}
	}
}
