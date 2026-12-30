package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/metacubex/mihomo/log"
	D "github.com/miekg/dns"
)

func TestDNSQueryRejectsPreviousScopeAfterHotReload(t *testing.T) {
	started, release := make(chan struct{}, 1), make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	defer resume()
	address := previewDNSFixture(t, "udp", func(w D.ResponseWriter, m *D.Msg) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		previewDNSAnswer(w, m)
	})
	e := featureEngine(t, fmt.Sprintf("dns: {nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", address))
	generation := e.generation
	reply := make(chan string, 1)
	go func() { reply <- e.Invoke("dns.query", `{"domain":"stale-scope.test","type":"A"}`) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("手动查询未到达本地上游")
	}
	next := startFeatureDNS(t, "192.0.2.44")
	refresh := featureCall(t, e, "core.start", StartOptions{
		Config:   fmt.Sprintf("dns: {nameserver: ['%s']}\nrules: ['MATCH,DIRECT']\n", next),
		Revision: "other", ProfileID: "different", SwitchProfile: true, HotReloadOnly: true, RefreshRevision: "feature",
	})
	resume()
	if !refresh.OK || generation != e.generation {
		t.Fatalf("热切换失败 %+v", refresh.Error)
	}
	var r Reply
	if err := json.Unmarshal([]byte(<-reply), &r); err != nil || r.OK || r.Error == nil || r.Error.Code != "STALE_OPERATION" {
		t.Fatalf("旧作用域查询错误返回 %+v %v", r, err)
	}
	for _, row := range e.dnsRecordsCopy() {
		if row.Initiator == "manual" && row.Domain == "stale-scope.test" {
			t.Fatal("旧解析结果进入新作用域的查询记录")
		}
	}
}

func TestDNSRingWrapPartialClearAndConcurrentWrites(t *testing.T) {
	e := NewEngine()
	const total = 20301
	for i := range total {
		e.appendDNSRecord(DNSRecord{Domain: strconv.Itoa(i), Cached: i%2 == 0})
	}
	if e.clearDNSRecords("cache") != 250 {
		t.Fatal("分类清理数量不正确")
	}
	rows := e.dnsRecordsCopy()
	for i, row := range rows {
		if row.Domain != strconv.Itoa(total-2-i*2) {
			t.Fatalf("环形记录清理后次序不正确 %d %s", i, row.Domain)
		}
	}
	var workers sync.WaitGroup
	for i := range 8 {
		workers.Go(func() {
			for j := range 1000 {
				e.appendDNSRecord(DNSRecord{Domain: strconv.Itoa(i*1000 + j), Answers: []string{"127.0.0.1"}})
				if j%200 == 0 {
					_ = e.dnsRecordsCopy()
				}
			}
		})
	}
	workers.Wait()
	if rows = e.dnsRecordsCopy(); len(rows) != dnsHistoryLimit {
		t.Fatalf("并发写入后记录数不正确 %d", len(rows))
	}
	rows[0].Answers[0] = "mutated"
	if e.dnsRecordsCopy()[0].Answers[0] != "127.0.0.1" {
		t.Fatal("历史与读取结果共享可变数据")
	}
	if e.clearDNSRecords("all") != dnsHistoryLimit || e.dnsOldest != 0 {
		t.Fatal("完全清除未重置环形游标")
	}
}

func TestLogBatchPreservesRotationOrderAndRedaction(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	if err := e.initializeLogFiles(); err != nil {
		t.Fatal(err)
	}
	limit := perCoreLogFileLimit(warningLogs)
	const tail = 7
	events := make(chan log.Event, limit+tail)
	for i := range limit + tail {
		events <- log.Event{LogLevel: log.WARNING, Payload: fmt.Sprintf("item-%d token=secret_value", i)}
	}
	close(events)
	drainCoreLogs(events, func() *Engine { return e })
	next := uint64(1)
	for _, pair := range []struct {
		name string
		want int
	}{{"core.log.1", limit}, {"core.log", tail}} {
		data, err := os.ReadFile(filepath.Join(e.dataDir, "logs", pair.name))
		if err != nil || bytes.Contains(data, []byte("secret_value")) {
			t.Fatalf("日志脱敏或写入失败 %v", err)
		}
		lines := bytes.Split(bytes.TrimSpace(data), []byte{'\n'})
		if len(lines) != pair.want {
			t.Fatalf("轮转时 %s 条数 %d，期望 %d", pair.name, len(lines), pair.want)
		}
		for _, line := range lines {
			var row LogRecord
			if json.Unmarshal(line, &row) != nil || row.ID != next {
				t.Fatalf("顺序错误，期望 %d，实际 %d", next, row.ID)
			}
			next++
		}
	}
	if _, err := e.invoke("logs.clear", "{}"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(e.dataDir, "logs", "core.log")); err != nil || info.Size() != 0 {
		t.Fatal("清空后仍有滞留日志")
	}
}
