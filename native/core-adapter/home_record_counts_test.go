package coreadapter

import (
	"strconv"
	"testing"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// 使用独立测试 ID 注册真实统计管理器可遍历的条目，无需建立网络连接。
type homeCountTracker struct {
	statistic.Tracker
	id   string
	info *statistic.TrackerInfo
}

func (c *homeCountTracker) ID() string                   { return c.id }
func (c *homeCountTracker) Info() *statistic.TrackerInfo { return c.info }

func TestHomeConnectionCountsIncludeRowsAboveDisplayLimit(t *testing.T) {
	e := NewEngine()
	var before RecordCounts
	e.connectionRecords(&before)
	for i := range 501 {
		network := C.TCP
		if i%2 == 1 {
			network = C.UDP
		}
		c := &homeCountTracker{id: "home-counter-" + strconv.Itoa(i),
			info: &statistic.TrackerInfo{Metadata: &C.Metadata{NetWork: network}}}
		c.info.UUID[14], c.info.UUID[15] = byte(i>>8), byte(i)
		statistic.DefaultManager.Join(c)
		t.Cleanup(func() { statistic.DefaultManager.Leave(c) })
	}
	var counts RecordCounts
	records := e.connectionRecords(&counts)
	if len(records) != 500 || counts.Connections-before.Connections != 501 ||
		counts.TCP-before.TCP != 251 || counts.UDP-before.UDP != 250 {
		t.Fatalf("明细上限不应截断计数，明细 %d，计数 %+v，初始 %+v", len(records), counts, before)
	}
}

func TestHomeSnapshotCountsRetainedDNSAcrossFiltersAndClear(t *testing.T) {
	e := NewEngine()
	e.appendDNSRecord(DNSRecord{Domain: "cached.test", Initiator: dnsInitiatorDirect, Cached: true})
	e.appendDNSRecord(DNSRecord{Domain: "node.test", Initiator: dnsInitiatorProxy})
	if len(e.filteredDNSRecords("node")) != 1 || e.snapshotLocked().RecordCounts.DNS != 2 {
		t.Fatal("分类读取改变了首页 DNS 总数")
	}
	e.clearDNSRecords("cache")
	if e.snapshotLocked().RecordCounts.DNS != 1 {
		t.Fatal("清理缓存分类后首页总数未更新")
	}
}
