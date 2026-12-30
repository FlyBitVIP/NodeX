package coreadapter

import (
	"strings"
	"sync"
	"sync/atomic"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

const (
	// 对随机子域名造成的高基数设界。未知来源独立保留，溢出的字节归入“其他”，不丢弃。
	trafficShardCount    = 32
	trafficNamesPerShard = 512
	trafficNamesPerDay   = 8192
	trafficOther         = "\x01"
)

type trafficEntry struct {
	trafficAmount
	label string
}

type trafficEntries map[string]*trafficEntry

func (entries trafficEntries) entry(name, label string, limit int) *trafficEntry {
	item := entries[name]
	if item == nil && name != "" && len(entries) >= limit {
		name, label = trafficOther, ""
		item = entries[name]
	}
	if item == nil {
		item = &trafficEntry{}
		entries[name] = item
	}
	if label != "" && item.label == "" {
		item.label = label
	}
	return item
}

type trafficPeriod struct {
	profile, date string
}

type trafficDetails map[trafficPeriod]trafficEntries

func (details trafficDetails) merge(period trafficPeriod, rows trafficEntries) {
	if len(rows) == 0 {
		return
	}
	if details[period] == nil {
		details[period] = make(trafficEntries)
	}
	for name, value := range rows {
		entry := details[period].entry(name, value.label, trafficNamesPerDay)
		entry.Upload += value.Upload
		entry.Download += value.Download
	}
}

type trafficShard struct {
	sync.Mutex
	epoch uint64
	rows  trafficEntries
}

// Mihomo 的 DefaultManager 进程内唯一。分片按连接分配，热门目标的多条连接
// 也不会争同一把锁。每次采样只交换映射，合并、排序和磁盘事务都在分片锁之外。
type trafficMeter struct {
	next   atomic.Uint64
	shards [trafficShardCount]trafficShard
}

var trafficCounters trafficMeter

func init() {
	statistic.NodexPrepareTraffic = func(metadata *C.Metadata) statistic.NodexCount {
		name, label := trafficIdentity(metadata)
		return trafficCounters.bind(name, label)
	}
}

func (meter *trafficMeter) bind(name, label string) statistic.NodexCount {
	shard := &meter.shards[meter.next.Add(1)%trafficShardCount]
	var cached *trafficEntry
	var epoch uint64
	// 在原 Push 调用点同时更新总量和明细，关闭连接后才完成的读写也会正常结算。
	// 长连接跨过采样、清空及切换订阅后，下一次有字节时自动取得新计数器。
	return func(manager *statistic.Manager, up, down int64) {
		if up <= 0 && down <= 0 {
			return
		}
		shard.Lock()
		if cached == nil || epoch != shard.epoch {
			if shard.rows == nil {
				shard.rows = make(trafficEntries)
			}
			cached = shard.rows.entry(name, label, trafficNamesPerShard)
			epoch = shard.epoch
		}
		if up > 0 {
			manager.PushUploaded(up)
			cached.Upload += up
		}
		if down > 0 {
			manager.PushDownloaded(down)
			cached.Download += down
		}
		shard.Unlock()
	}
}

func (meter *trafficMeter) take(manager *statistic.Manager) (trafficAmount, [trafficShardCount]trafficEntries) {
	var rows [trafficShardCount]trafficEntries
	for i := range meter.shards {
		meter.shards[i].Lock()
	}
	up, down := manager.Total()
	for i := range meter.shards {
		shard := &meter.shards[i]
		rows[i], shard.rows = shard.rows, nil
		shard.epoch++
		shard.Unlock()
	}
	return trafficAmount{up, down}, rows
}

// 仅保留归属标识，排除控制字符、路径及用户名等非目标信息。
func validTrafficName(name string) bool {
	return len(name) <= 255 && !strings.ContainsAny(name, "\x00\x01\r\n\t /\\:@?#")
}
