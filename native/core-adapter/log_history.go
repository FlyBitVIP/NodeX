package coreadapter

import (
	"container/list"
	"strings"
)

const (
	debugLogs = iota
	infoLogs
	warningLogs
	errorLogs
	unknownLogs
)

// 未知等级共用最后一个桶，不能用新的等级名称不断创建新的配额。
var logLimits = [...]int{3000, 1000, 500, 500, 200}

func logBucket(level string) int {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "debug":
		return debugLogs
	case "info":
		return infoLogs
	case "warn", "warning":
		return warningLogs
	case "error":
		return errorLogs
	default:
		return unknownLogs
	}
}

type logSlots struct {
	entries []*list.Element
	oldest  int
}

type logHistory struct {
	ordered list.List
	buckets [len(logLimits)]logSlots
	lastID  uint64
}

// 同等级写满后把最旧节点移动到末尾并复用；其他等级保留原顺序。每次写入 O(1)。
func (h *logHistory) add(record LogRecord) LogRecord {
	h.lastID++
	record.ID = h.lastID
	kind := logBucket(record.Level)
	bucket := &h.buckets[kind]
	if len(bucket.entries) < logLimits[kind] {
		bucket.entries = append(bucket.entries, h.ordered.PushBack(record))
	} else {
		element := bucket.entries[bucket.oldest]
		element.Value = record
		h.ordered.MoveToBack(element)
		bucket.oldest = (bucket.oldest + 1) % len(bucket.entries)
	}
	return record
}

func (h *logHistory) clear() {
	// 游标只前进，使清除前的分页读取不会命中新日志。
	*h = logHistory{lastID: h.lastID}
}

type logPage struct {
	Rows    []LogRecord `json:"rows"`
	Through uint64      `json:"through"`
	Next    uint64      `json:"next"`
	More    bool        `json:"more"`
}

// through 固定第一次请求看到的末尾。并发追加和分级淘汰都不会导致分页重复或追不上写入。
func (h *logHistory) page(after, through uint64, limit int) logPage {
	if through == 0 || through > h.lastID {
		through = h.lastID
	}
	result := logPage{Rows: make([]LogRecord, 0, min(limit, h.ordered.Len())), Through: through, Next: after}
	for node := h.ordered.Front(); node != nil; node = node.Next() {
		record := node.Value.(LogRecord)
		if record.ID <= after {
			continue
		}
		if record.ID > through {
			break
		}
		if len(result.Rows) == limit {
			result.More = true
			break
		}
		result.Rows = append(result.Rows, record)
		result.Next = record.ID
	}
	return result
}
