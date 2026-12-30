package coreadapter

import (
	"cmp"
	"net/netip"
	"slices"
)

type EntryDNSResolverResult struct {
	Upstream string            `json:"upstream"`
	Answers  []EntryDNSAddress `json:"answers"`
	index    int               // 不公开 DoH 路径，也不合并同一主机上不同的解析器配置。
}

type EntryDNSAddress struct {
	Address string  `json:"address"`
	TTL     *uint32 `json:"ttl,omitempty"`
}

// 合并前记录各上游的独立应答。同一地址在多个上游的 TTL 可能不同，
// 因此不能从拨号使用的地址并集和最短有效期反推这些数据。
type diagnosisResolverKey struct {
	upstream string
	index    int
}

type diagnosisResolverAnswers map[diagnosisResolverKey]map[string]*uint32

func (answers diagnosisResolverAnswers) add(key diagnosisResolverKey, addr string, ttl *uint32) {
	row := answers[key]
	if row == nil {
		row = make(map[string]*uint32)
		answers[key] = row
	}
	if addr == "" {
		return
	}
	previous, present := row[addr]
	if !present || ttl != nil && (previous == nil || *ttl < *previous) {
		row[addr] = ttl
	}
}

func (answers diagnosisResolverAnswers) mergeVisible(groups []EntryDNSResolverResult, visible []string) {
	visibleSet := make(map[string]bool, len(visible))
	for _, addr := range visible {
		visibleSet[addr] = true
	}
	for _, group := range groups {
		key := diagnosisResolverKey{upstream: group.Upstream, index: group.index}
		answers.add(key, "", nil)
		for _, answer := range group.Answers {
			if visibleSet[answer.Address] {
				answers.add(key, answer.Address, answer.TTL)
			}
		}
	}
}

func (answers diagnosisResolverAnswers) results(elapsed uint32) []EntryDNSResolverResult {
	var ordered []EntryDNSResolverResult
	for key, row := range answers {
		group := EntryDNSResolverResult{Upstream: key.upstream, index: key.index, Answers: make([]EntryDNSAddress, 0, len(row))}
		for addr, atQuery := range row {
			answer := EntryDNSAddress{Address: addr}
			if atQuery != nil {
				ttl := *atQuery - min(*atQuery, elapsed)
				answer.TTL = &ttl
			}
			group.Answers = append(group.Answers, answer)
		}
		slices.SortFunc(group.Answers, func(a, b EntryDNSAddress) int {
			return netip.MustParseAddr(a.Address).Compare(netip.MustParseAddr(b.Address))
		})
		ordered = append(ordered, group)
	}
	slices.SortFunc(ordered, func(a, b EntryDNSResolverResult) int {
		if a.Upstream == b.Upstream {
			return cmp.Compare(a.index, b.index)
		}
		return cmp.Compare(a.Upstream, b.Upstream)
	})
	return ordered
}
