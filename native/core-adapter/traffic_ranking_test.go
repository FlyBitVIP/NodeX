//go:build !android

package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/socks5"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

func trafficReport(t *testing.T, e *Engine, profiles []string, days, page int) trafficResult {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{"profileIds": profiles, "days": days, "page": page})
	r, err := e.invoke("traffic.get", string(payload))
	if err != nil {
		t.Fatal(err)
	}
	result := r.(trafficResult)
	if result.Breakdown == nil || result.Breakdown.Kind != "domain" {
		t.Fatalf("未返回明细 %+v", result)
	}
	return result
}

func TestTrafficRealMixedDomainAndShortConnections(t *testing.T) {
	e := featureEngine(t, "hosts: {'tcp.traffic.test': 127.0.0.1, 'udp.traffic.test': 127.0.0.1}\nrules: ['MATCH,DIRECT']")
	e.mu.Lock()
	e.startTrafficLocked("p")
	e.mu.Unlock()
	target, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		for {
			incoming, err := target.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(5 * time.Second))
				_, _ = io.Copy(c, c)
			}(incoming)
		}
	}()
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	go func() {
		var packet [4096]byte
		for {
			n, addr, err := udp.ReadFrom(packet[:])
			if err != nil {
				return
			}
			_, _ = udp.WriteTo(packet[:n], addr)
		}
	}()
	port := fmt.Sprintf("127.0.0.1:%d", e.port)
	body := bytes.Repeat([]byte("nodex"), 2048)
	for i := 0; i < 8; i++ {
		conn, err := net.DialTimeout("tcp4", port, 3*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
		if _, err = socks5.ClientHandshake(conn, socks5.ParseAddr(fmt.Sprintf("tcp.traffic.test:%d", target.Addr().(*net.TCPAddr).Port)), socks5.CmdConnect, nil); err != nil {
			conn.Close()
			t.Fatal(err)
		}
		if _, err := conn.Write(body); err != nil {
			conn.Close()
			t.Fatal(err)
		}
		back := make([]byte, len(body))
		_, err = io.ReadFull(conn, back)
		conn.Close()
		if err != nil || !bytes.Equal(back, body) {
			t.Fatalf("真实 TCP 返回内容不一致: %v", err)
		}
	}
	conn, err := net.DialTimeout("udp4", port, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	datagram := bytes.Repeat([]byte("test"), 221)
	packet, err := socks5.EncodeUDPPacket(socks5.ParseAddr(fmt.Sprintf("udp.traffic.test:%d", udp.LocalAddr().(*net.UDPAddr).Port)), datagram)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write(packet); err != nil {
		t.Fatal(err)
	}
	var response [4096]byte
	n, err := conn.Read(response[:])
	if err != nil {
		t.Fatal(err)
	}
	_, data, err := socks5.DecodeUDPPacket(response[:n])
	if err != nil || !bytes.Equal(data, datagram) {
		t.Fatal("真实 UDP 返回内容不一致")
	}
	if _, err := e.invoke("core.stop", "{}"); err != nil {
		t.Fatal(err)
	}
	// 全部连接已经关闭，不能靠活动列表来补计。
	got := trafficReport(t, e, []string{"p", "p"}, 7, 1)
	want := int64(len(body)*8 + len(datagram))
	if len(got.Rows) != 1 || got.Rows[0].Upload != want || got.Rows[0].Download != want {
		t.Fatalf("日汇总 %+v / 预期上下行各 %d", got.Rows, want)
	}
	rows := got.Breakdown.Rows
	if len(rows) != 2 || rows[0].Name != "tcp.traffic.test" || rows[1].Name != "udp.traffic.test" ||
		rows[0].Upload != int64(len(body)*8) || rows[0].Download != int64(len(body)*8) ||
		rows[1].Upload != int64(len(datagram)) || rows[1].Download != int64(len(datagram)) {
		t.Fatalf("真实入口流量统计错误：%+v", rows)
	}
}

func TestTrafficDomainIdentity(t *testing.T) {
	for _, tt := range []struct{ host, sniff, want string }{
		{"Example.ORG.", "", "example.org"}, {"example.org", "other.EXAMPLE", "other.example"},
		{"127.0.0.1", "", ""}, {"", "::1", ""}, {"host.example", "198.18.0.1", "host.example"},
		{"https://example.com/login", "", ""}, {"user:password@site.test", "", ""}, {"bad\nheader", "", ""},
	} {
		if got, _ := trafficIdentity(&C.Metadata{Host: tt.host, SniffHost: tt.sniff}); got != tt.want {
			t.Fatalf("域名识别 %q -> %q", tt.host, got)
		}
	}
}

// 同一连接跨过清空和切换订阅，字节只归属各自时间段；重开后不重复提交。
func TestTrafficLongConnectionRestartAndClear(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	e.startTrafficLocked("a")
	t.Cleanup(func() { e.mu.Lock(); e.stopTrafficLocked(); e.mu.Unlock() })
	add := statistic.NodexPrepareTraffic(&C.Metadata{Host: "a.example"})
	add(statistic.DefaultManager, 12, 29)
	if got := trafficReport(t, e, []string{"a"}, 7, 1); got.Breakdown.Total != 1 || got.Breakdown.Rows[0].Download != 29 {
		t.Fatal(got)
	}
	if _, err := e.invoke("traffic.clear", `{"profileIds":["a"]}`); err != nil {
		t.Fatal(err)
	}
	add(statistic.DefaultManager, 8, 5)
	e.mu.Lock()
	e.startTrafficLocked("b")
	e.mu.Unlock()
	add(statistic.DefaultManager, 10, 11)
	e.mu.Lock()
	e.stopTrafficLocked()
	e.mu.Unlock()
	other := NewEngine()
	other.dataDir = e.dataDir
	for _, s := range []struct {
		ids  []string
		want trafficAmount
	}{
		{[]string{"a"}, trafficAmount{8, 5}}, {[]string{"b"}, trafficAmount{10, 11}}, {[]string{"b", "b", "a"}, trafficAmount{18, 16}},
	} {
		got := trafficReport(t, other, s.ids, 1, 1)
		if got.Breakdown.Total != 1 || got.Breakdown.Rows[0].trafficAmount != s.want || got.Rows[0].trafficAmount != s.want {
			t.Fatalf("归属错误 %+v %+v", got.Rows, got.Breakdown)
		}
	}
}

func TestTrafficMigrationAndRetention(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	now := time.Now()
	today, yesterday := now.Format(trafficDate), now.AddDate(0, 0, -1).Format(trafficDate)
	legacy := filepath.Join(e.dataDir, "traffic-history.json")
	data, _ := json.Marshal(trafficStore{RetentionDays: 31, Profiles: trafficHistory{"a": {yesterday: {Upload: 19}}}})
	if err := os.WriteFile(legacy, data, 0600); err != nil {
		t.Fatal(err)
	}
	e.traffic.pending = trafficHistory{"a": {today: {Download: 30}, yesterday: {Upload: 1}}}
	e.traffic.details = trafficDetails{
		{"a", today}:     {"a.b": {trafficAmount: trafficAmount{Download: 30}}},
		{"a", yesterday}: {"c.d": {trafficAmount: trafficAmount{Upload: 1}}},
	}
	got := trafficReport(t, e, []string{"a"}, 30, 1)
	if got.RetentionDays != 31 || got.Breakdown.Total != 3 || got.Breakdown.Rows[1].Name != "" || got.Breakdown.Rows[1].Upload != 19 {
		t.Fatalf("迁移错误 %+v %+v", got, got.Breakdown)
	}
	if _, err := os.Stat(legacy); !os.IsNotExist(err) {
		t.Fatal("不应遗留重复的过期数据")
	}
	for _, days := range []int{1, 180} {
		if _, err := e.invoke("traffic.retention", fmt.Sprintf(`{"retentionDays":%d}`, days)); err != nil {
			t.Fatal(err)
		}
		got = trafficReport(t, e, []string{"a"}, 30, 1)
		if got.Breakdown.Days != min(30, days) || got.Breakdown.Total != 1 || len(got.Rows) != 1 || got.Breakdown.Rows[0].Name != "a.b" {
			t.Fatal(got.Breakdown)
		}
	}
	empty := trafficReport(t, e, []string{"none"}, 1, 3)
	raw, _ := json.Marshal(empty)
	if empty.Breakdown.Rows == nil || !bytes.Contains(raw, []byte(`"rows":[]`)) {
		t.Fatal(string(raw))
	}
}

func TestTrafficMeterStress(t *testing.T) {
	var meter trafficMeter
	manager := new(statistic.Manager)
	var workers sync.WaitGroup
	const connections, writes = 256, 4096
	for i := 0; i < connections; i++ {
		add := meter.bind(fmt.Sprintf("n%d.example", i%32), "")
		workers.Go(func() {
			for j := 0; j < writes; j++ {
				add(manager, 13, 7)
			}
		})
	}
	accumulated := trafficAmount{}
	drain := func() {
		totals, shards := meter.take(manager)
		for _, shard := range shards {
			for _, v := range shard {
				accumulated.Upload += v.Upload
				accumulated.Download += v.Download
			}
		}
		if totals != accumulated {
			t.Fatalf("并发采样不守恒：%+v / %+v", totals, accumulated)
		}
	}
	for i := 0; i < 100; i++ {
		drain()
	}
	workers.Wait()
	drain()
	if accumulated != (trafficAmount{connections * writes * 13, connections * writes * 7}) {
		t.Fatal(accumulated)
	}
}

func TestTrafficPagedRankingAndFailedPersistence(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	today := time.Now().Format(trafficDate)
	r := trafficEntries{}
	var total int64
	for i := 1; i <= 23; i++ {
		up := int64(i) * 1024
		total += up
		r[fmt.Sprintf("app%02d", i)] = &trafficEntry{trafficAmount: trafficAmount{Upload: up}, label: fmt.Sprintf("应用 %d", i)}
	}
	e.traffic.pending = trafficHistory{"p": {today: {Upload: total}}}
	e.traffic.details = trafficDetails{{"p", today}: r}
	path := filepath.Join(e.dataDir, "traffic-history.db")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := e.invoke("traffic.get", `{"profileIds":["p"],"days":7}`); err == nil {
		t.Fatal("故障存储未报错")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	var sum int64
	for page := 1; page <= 3; page++ {
		got := trafficReport(t, e, []string{"p"}, 7, page)
		detail := got.Breakdown
		if detail.Total != 23 || detail.Page != page || detail.PageSize != 10 || len(detail.Rows) != min(10, 33-page*10) {
			t.Fatal(detail)
		}
		for i, v := range detail.Rows {
			want := 23 - 10*(page-1) - i
			if v.Name != fmt.Sprintf("app%02d", want) || v.Label != fmt.Sprintf("应用 %d", want) {
				t.Fatal(v)
			}
			sum += v.Upload
		}
	}
	if sum != total || trafficReport(t, e, []string{"p"}, 7, 999999).Breakdown.Page != 3 {
		t.Fatal("重复计量或末页错误")
	}
	for _, bad := range []string{`{"days":-1}`, `{"days":181}`, `{"page":-2}`} {
		if _, err := e.invoke("traffic.get", bad); err == nil {
			t.Fatal(bad)
		}
	}
}

func TestTrafficHighCardinalityKeepsTotals(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	today := time.Now().Format(trafficDate)
	const n = trafficNamesPerDay + 1500
	entries := make(trafficEntries, n)
	for i := range n {
		entries[fmt.Sprintf("%d.example.test", i)] = &trafficEntry{trafficAmount: trafficAmount{Download: 1}}
	}
	e.traffic.pending = trafficHistory{"p": {today: {Download: n}}}
	e.traffic.details = trafficDetails{{"p", today}: entries}
	result := trafficReport(t, e, []string{"p"}, 7, 1)
	if result.Breakdown.Total != trafficNamesPerDay+1 || !result.Breakdown.Rows[0].Other || result.Breakdown.Rows[0].Download != 1500 ||
		result.Rows[0].Download != n {
		t.Fatalf("高基数限额错误 %+v", result.Breakdown)
	}
	if _, err := e.invoke("traffic.clear", `{"profileIds":["p"]}`); err != nil {
		t.Fatal(err)
	}
	if got := trafficReport(t, e, []string{"p"}, 7, 1); got.Breakdown.Total != 0 || len(got.Rows) > 0 {
		t.Fatal(got)
	}
}

func TestTrafficConcurrentReadAndClear(t *testing.T) {
	e := NewEngine()
	e.dataDir = t.TempDir()
	e.startTrafficLocked("a")
	defer e.stopTrafficLocked()
	add := statistic.NodexPrepareTraffic(&C.Metadata{Host: "example.test"})
	var workers sync.WaitGroup
	for i := 0; i < 3; i++ {
		workers.Go(func() {
			for n := 0; n < 12; n++ {
				add(statistic.DefaultManager, 1, 2)
				if i == 0 && n%2 == 0 {
					if _, err := e.invoke("traffic.clear", `{"profileIds":["a"]}`); err != nil {
						t.Error(err)
						return
					}
					continue
				}
				r, err := e.invoke("traffic.get", `{"profileIds":["a"],"days":7,"page":1}`)
				if err != nil {
					t.Error(err)
					return
				}
				got := r.(trafficResult)
				if len(got.Rows) != got.Breakdown.Total || len(got.Rows) > 0 && got.Rows[0].trafficAmount != got.Breakdown.Rows[0].trafficAmount {
					t.Errorf("并发清空时明细与总量不符 %+v %+v", got.Rows, got.Breakdown)
					return
				}
			}
		})
	}
	workers.Wait()
}
