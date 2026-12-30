package coreadapter

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/metacubex/mihomo/tunnel/statistic"
)

func TestTrafficSampleSwitchClearAndRestart(t *testing.T) {
	e := NewEngine()
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	port := 0
	options := StartOptions{Config: "rules: ['MATCH,DIRECT']", Port: &port, ProfileID: "one"}
	mustStart := func(options StartOptions) {
		t.Helper()
		e.mu.Lock()
		defer e.mu.Unlock()
		if _, err := e.startLocked(options); err != nil {
			t.Fatal(err)
		}
	}
	query := func(method, payload string) trafficResult {
		t.Helper()
		value, err := e.invoke(method, payload)
		if err != nil {
			t.Fatal(err)
		}
		return value.(trafficResult)
	}
	mustStop := func() {
		t.Helper()
		if _, err := e.invoke("core.stop", "{}"); err != nil {
			t.Fatal(err)
		}
	}
	mustStart(options)
	t.Cleanup(mustStop)
	statistic.DefaultManager.PushUploaded(19)
	statistic.DefaultManager.PushDownloaded(17)
	options.ProfileID, options.ConfirmReconnect, options.SwitchProfile = "two", true, true
	mustStart(options)
	statistic.DefaultManager.PushUploaded(4)
	statistic.DefaultManager.PushDownloaded(7)
	first := query("traffic.get", `{"profileIds":["one","one"]}`)
	if len(first.Rows) != 1 || first.Rows[0].trafficAmount != (trafficAmount{19, 17}) {
		t.Fatalf("同配置切换归属或订阅去重错误：%+v", first)
	}
	if value := query("traffic.clear", `{"profileIds":["two"]}`); len(value.Rows) != 0 {
		t.Fatalf("清空后仍存在旧增量：%+v", value)
	}
	statistic.DefaultManager.PushDownloaded(8)
	mustStop()
	// 新实例从磁盘读到其他订阅及清空后产生的流量。
	reader := NewEngine()
	reader.dataDir = e.dataDir
	got, err := reader.updateTrafficLocked(time.Now(), []string{"one", "two"}, false, nil)
	if err != nil || len(got.Rows) != 1 || got.Rows[0].trafficAmount != (trafficAmount{19, 25}) {
		t.Fatalf("停止持久化或统计隔离错误：%+v, %v", got, err)
	}
}

func TestTrafficRetentionUsesLocalCalendarAndRetriesDiskFailure(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	local := time.FixedZone("UTC+8", 8*60*60)
	now := time.Date(2026, 11, 19, 0, 0, 1, 0, local)
	e.traffic.profile = "one"
	midnight := now.Add(-time.Second)
	e.traffic.sample(trafficSampleTime(now, now.Add(-2*time.Second), midnight), trafficAmount{Upload: 5})
	e.traffic.sample(now, trafficAmount{Upload: 7, Download: 10})
	e.traffic.pending.add("one", now.AddDate(0, 0, -180).Format(trafficDate), trafficAmount{Upload: 500})

	path := filepath.Join(e.dataDir, "traffic-history.json")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := e.updateTrafficLocked(now, []string{"one"}, false, nil); err == nil {
		t.Fatal("存储异常应返回错误")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	got, err := e.updateTrafficLocked(now, []string{"one"}, false, nil)
	if err != nil || got.RetentionDays != 7 || len(got.Rows) != 2 ||
		got.Rows[0] != (trafficDay{Date: "2026-11-19", trafficAmount: trafficAmount{2, 10}}) ||
		got.Rows[1] != (trafficDay{Date: "2026-11-18", trafficAmount: trafficAmount{Upload: 5}}) {
		t.Fatalf("首次写入和默认日期裁剪错误：%+v, %v", got, err)
	}
	oneDay := 1
	got, err = e.updateTrafficLocked(now, []string{"one"}, false, &oneDay)
	if err != nil || got.RetentionDays != 1 || len(got.Rows) != 1 || got.Rows[0].Upload != 2 {
		t.Fatalf("修改保存天数未立即裁剪，或持久化重试重复累计：%+v, %v", got, err)
	}
	if _, err := e.trafficCommandLocked("traffic.clear", `{"profileIds":[]}`); err == nil {
		t.Fatal("空选项不能清空统计")
	}
	if _, err := e.trafficCommandLocked("traffic.retention", `{"retentionDays":181}`); err == nil {
		t.Fatal("保存天数不能超过 180")
	}
}

func TestTrafficStoreKeepsConcurrentHostUpdates(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 19, 0, 0, 0, 0, time.UTC)
	var hosts sync.WaitGroup
	for _, profile := range []string{"old", "new"} {
		hosts.Go(func() {
			e := NewEngine()
			e.dataDir = dir
			e.traffic.pending = make(trafficHistory)
			e.traffic.pending.add(profile, now.Format(trafficDate), trafficAmount{Upload: 30})
			if _, err := e.updateTrafficLocked(now, nil, false, nil); err != nil {
				t.Errorf("保存宿主增量失败：%v", err)
			}
		})
	}
	hosts.Wait()
	reader := NewEngine()
	reader.dataDir = dir
	result, err := reader.updateTrafficLocked(now, []string{"old", "new"}, false, nil)
	if err != nil || len(result.Rows) != 1 || result.Rows[0].Upload != 60 {
		t.Fatalf("宿主接管期间丢失统计：%+v, %v", result, err)
	}
}
