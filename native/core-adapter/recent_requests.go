package coreadapter

import (
	"bytes"
	"net"
	"net/netip"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

const maxRecentRequests = 500

// 只持有官方 TrackerInfo，不持有 socket。Tracker 离开活动表后，原子计数器仍可给出最终字节数。
// 最近请求以 UUID 去重并按开始时间保留，新快照不会让长连接排到新请求前面。
type recentRequestHistory struct {
	mu       sync.Mutex
	newest   []*statistic.TrackerInfo
	seen     map[[16]byte]struct{}
	queued   bool
	lastScan time.Time
}

func connectionRecord(info *statistic.TrackerInfo) ConnectionRecord {
	meta := info.Metadata
	process := meta.Process
	if process == "" && meta.Type == C.INNER {
		process = C.MihomoName
	}
	if process == "" && meta.ProcessPath != "" {
		process = path.Base(strings.ReplaceAll(meta.ProcessPath, "\\", "/"))
	}
	row := ConnectionRecord{
		ID: info.UUID.String(), Process: process, Network: meta.NetWork.String(), Inbound: meta.Type.String(),
		Rule: strings.TrimSpace(info.Rule + " " + info.RulePayload), Chain: info.Chain.String(), Outbound: info.Chain.Last(),
		Upload: info.UploadTotal.Load(), Download: info.DownloadTotal.Load(), StartedAt: info.Start.UTC().Format(time.RFC3339Nano),
	}
	if meta.SourceValid() {
		row.Source = meta.SourceAddress()
	}
	if meta.Valid() {
		row.Destination = meta.RemoteAddress()
	}
	// 使用内核为该连接保留的目标域名或嗅探域名。共享 IP 的 DNS 历史无法证明域名归属。
	host, ip := meta.Host, meta.DstIP
	if literal, err := netip.ParseAddr(host); err == nil {
		host = ""
		if !ip.IsValid() {
			ip = literal
		}
	}
	if host == "" {
		if _, err := netip.ParseAddr(meta.SniffHost); err != nil {
			host = meta.SniffHost
		}
	}
	row.DestinationHost = host
	// 内置 DIRECT 拨号可用独立 DNS，实际 TCP 对端优先于规则阶段的解析地址。
	// 供应商可定义同名节点，且名称可空，只在链路没有经过代理组时使用此依据。
	if meta.NetWork == C.TCP && row.Outbound == "DIRECT" && len(info.Chain) == 1 && len(info.ProviderChain) == 1 && info.ProviderChain[0] == "" {
		if peer, err := netip.ParseAddr(meta.RemoteDst); err == nil {
			ip = peer
		}
	}
	if ip.IsValid() {
		row.DestinationAddress = netip.AddrPortFrom(ip.Unmap(), meta.DstPort).String()
	} else if host != "" && row.Destination == "" {
		row.Destination = net.JoinHostPort(host, strconv.Itoa(int(meta.DstPort)))
	}
	return row
}

func newerRequest(a, b *statistic.TrackerInfo) bool {
	return a.Start.After(b.Start) || (a.Start.Equal(b.Start) && bytes.Compare(a.UUID[:], b.UUID[:]) > 0)
}

func (h *recentRequestHistory) observe(info *statistic.TrackerInfo) {
	if info == nil || info.Metadata == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, exists := h.seen[info.UUID]; exists {
		return
	}
	if len(h.newest) == maxRecentRequests {
		oldest := h.newest[maxRecentRequests-1]
		if !newerRequest(info, oldest) {
			return
		}
		delete(h.seen, oldest.UUID)
		h.newest = h.newest[:maxRecentRequests-1]
	}
	if h.seen == nil {
		h.seen = make(map[[16]byte]struct{})
	}
	i := sort.Search(len(h.newest), func(i int) bool { return newerRequest(info, h.newest[i]) })
	h.newest = slices.Insert(h.newest, i, info)
	h.seen[info.UUID] = struct{}{}
}

// 路由成功时仅发出一次合并采样请求。每个实例最多有一个待执行定时器，每秒最多四次扫描；
// 注册 Tracker 发生在 Mihomo 打印路由日志之后，所以日志本身不能用来推测连接 ID 或流量。
func (e *Engine) scheduleRequestObservation() {
	h := &e.recentRequests
	h.mu.Lock()
	if h.queued {
		h.mu.Unlock()
		return
	}
	h.queued = true
	delay := max(10*time.Millisecond, time.Until(h.lastScan.Add(250*time.Millisecond)))
	h.mu.Unlock()
	time.AfterFunc(delay, func() {
		if dnsRecorderOwner.Load() == e {
			statistic.DefaultManager.Range(func(tracker statistic.Tracker) bool {
				h.observe(tracker.Info())
				return true
			})
		}
		h.mu.Lock()
		h.lastScan, h.queued = time.Now(), false
		h.mu.Unlock()
	})
}

func (h *recentRequestHistory) trackers() []*statistic.TrackerInfo {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.newest)
}

func (h *recentRequestHistory) records() []ConnectionRecord {
	trackers := h.trackers()
	rows := make([]ConnectionRecord, len(trackers))
	for i, info := range trackers {
		rows[i] = connectionRecord(info)
	}
	return rows
}

func (e *Engine) recentRequestCount() int {
	e.recentRequests.mu.Lock()
	defer e.recentRequests.mu.Unlock()
	return len(e.recentRequests.newest)
}
