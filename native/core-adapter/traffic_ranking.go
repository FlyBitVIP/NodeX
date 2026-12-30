package coreadapter

import (
	"cmp"
	"encoding/binary"
	"slices"
	"time"

	bolt "github.com/metacubex/bbolt"
)

const (
	trafficPageSize = 10
	// 极端情况下跨多月、跨订阅合并也不能耗尽移动端内存。
	trafficRankingLimit = 65536
)

type trafficBreakdownRow struct {
	Name  string `json:"name"`
	Label string `json:"label,omitempty"`
	Other bool   `json:"other,omitempty"`
	trafficAmount
}

type trafficBreakdown struct {
	Kind     string                `json:"kind"`
	Days     int                   `json:"days"`
	Page     int                   `json:"page"`
	PageSize int                   `json:"pageSize"`
	Total    int                   `json:"total"`
	Rows     []trafficBreakdownRow `json:"rows"`
}

func readTrafficRanking(directory string, now time.Time, profiles []string, days, page int) (trafficResult, error) {
	var result trafficResult
	rows := make(trafficEntries)
	err := withTrafficDB(directory, true, func(db *bolt.DB) error {
		return db.View(func(tx *bolt.Tx) error {
			root := tx.Bucket(trafficRoot)
			if root == nil {
				return errTrafficData
			}
			store, err := decodeTrafficStore(root.Get(trafficSummaryKey))
			if err != nil {
				return err
			}
			result = aggregateTraffic(store, now, profiles)
			days = min(days, store.RetentionDays)
			cutoff := now.AddDate(0, 0, 1-days).Format(trafficDate)
			selected := make(map[string]bool, len(profiles))
			for _, id := range profiles {
				if selected[id] {
					continue
				}
				selected[id] = true
				for _, day := range result.Rows {
					if day.Date < cutoff || day.Date > result.Today {
						continue
					}
					amount, ok := store.Profiles[id][day.Date]
					if !ok {
						continue
					}
					bucket := root.Bucket([]byte(day.Date + id))
					if err := collectTrafficDay(rows, bucket, amount); err != nil {
						return err
					}
				}
			}
			return nil
		})
	})
	if err != nil {
		return trafficResult{}, failure("TRAFFIC_STORAGE", "无法读取流量统计明细", true)
	}
	result.Breakdown = paginateTraffic(rows, days, page)
	return result, nil
}

func collectTrafficDay(rows trafficEntries, bucket *bolt.Bucket, remaining trafficAmount) error {
	if bucket != nil {
		err := bucket.ForEach(func(key, raw []byte) error {
			if len(raw) < 16 || len(key) < 1 {
				return errTrafficData
			}
			up, down := int64(binary.BigEndian.Uint64(raw)), int64(binary.BigEndian.Uint64(raw[8:]))
			if up < 0 || down < 0 || up > remaining.Upload || down > remaining.Download {
				return errTrafficData
			}
			item := rows.entry(string(key[1:]), string(raw[16:]), trafficRankingLimit)
			item.Upload += up
			item.Download += down
			remaining.Upload -= up
			remaining.Download -= down
			return nil
		})
		if err != nil {
			return err
		}
	}
	// 缺少连接来源的历史日汇总保留字节数并标记为未识别，不计入新流量所属应用。
	if remaining.Upload > 0 || remaining.Download > 0 {
		item := rows.entry("", "", trafficRankingLimit)
		item.Upload += remaining.Upload
		item.Download += remaining.Download
	}
	return nil
}

func paginateTraffic(entries trafficEntries, days, page int) *trafficBreakdown {
	rows := make([]trafficBreakdownRow, 0, len(entries))
	for name, entry := range entries {
		row := trafficBreakdownRow{Name: name, Label: entry.label, trafficAmount: entry.trafficAmount}
		if name == trafficOther {
			row.Name, row.Other = "", true
		}
		rows = append(rows, row)
	}
	// 总量相同时按稳定标识排序，避免连续刷新时同流量条目在分页间漂移。
	slices.SortFunc(rows, func(a, b trafficBreakdownRow) int {
		if c := cmp.Compare(b.Upload+b.Download, a.Upload+a.Download); c != 0 {
			return c
		}
		if a.Other != b.Other {
			if a.Other {
				return 1
			}
			return -1
		}
		return cmp.Compare(a.Name, b.Name)
	})
	page = max(1, min(page, (len(rows)+trafficPageSize-1)/trafficPageSize))
	start := (page - 1) * trafficPageSize
	return &trafficBreakdown{Kind: trafficKind, Days: days, Page: page, PageSize: trafficPageSize, Total: len(rows),
		Rows: slices.Clone(rows[start:min(start+trafficPageSize, len(rows))])}
}
