package coreadapter

import (
	"encoding/binary"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

func TestRecentRequestsKeepLatestUniqueTrackers(t *testing.T) {
	var h recentRequestHistory
	start := time.Now()
	first := &statistic.TrackerInfo{Start: start, Metadata: &C.Metadata{}}
	h.observe(first)
	for i := 1; i <= maxRecentRequests; i++ {
		info := &statistic.TrackerInfo{Start: start.Add(time.Duration(i) * time.Second), Metadata: &C.Metadata{}}
		binary.BigEndian.PutUint32(info.UUID[12:], uint32(i))
		h.observe(info)
		h.observe(info)
	}
	h.observe(first)
	rows := h.records()
	if len(rows) != maxRecentRequests || rows[len(rows)-1].StartedAt != start.Add(time.Second).UTC().Format(time.RFC3339Nano) {
		t.Fatalf("历史应按开始时间保留最新的 %d 个 UUID，重复或较旧的连接不应挤走新记录", maxRecentRequests)
	}
	if rows[0].Source != "" {
		t.Fatal("未提供来源时不应输出无效的地址或端口")
	}
}

func TestRecentRequestsKeepFinalRealTrafficAfterClose(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	echo := startEcho(t)
	conn := connectSocks(t, echo, e.port)
	t.Cleanup(func() { _ = conn.Close() })
	first, last := "first-payload", "last-payload-after-observation"
	assertEcho(t, conn, first)
	// 不调用快照，验证路由事件可自行触发采集。
	var id string
	for deadline := time.Now().Add(3 * time.Second); id == "" && time.Now().Before(deadline); {
		for _, row := range e.recentRequests.records() {
			if row.Destination == echo.String() {
				id = row.ID
			}
		}
		if id == "" {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if id == "" {
		t.Fatal("真实的本地 SOCKS 请求未进入历史")
	}
	assertEcho(t, conn, last)
	_ = conn.Close()
	for deadline := time.Now().Add(2 * time.Second); statistic.DefaultManager.Get(id) != nil && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if statistic.DefaultManager.Get(id) != nil {
		t.Fatal("测试连接仍在活动表中")
	}
	data, err := e.invoke("records.get", `{"kind":"requests"}`)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, row := range data.([]ConnectionRecord) {
		if row.ID != id {
			continue
		}
		count++
		total := int64(len(first) + len(last))
		if row.Upload != total || row.Download != total || row.Outbound != "DIRECT" || row.Network != "tcp" {
			t.Fatalf("连接关闭后应读取实际完整字节和实际出口：%+v", row)
		}
	}
	if count != 1 || NewEngine().recentRequestCount() != 0 {
		t.Fatal("请求重复、缺失或泄漏到了另一个内核实例")
	}
}
