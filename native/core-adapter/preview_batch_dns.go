package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync"
	"time"

	D "github.com/miekg/dns"
)

type previewBatchDNSKey struct{}

type previewDNSQuestion struct {
	endpoint previewDNSEndpoint
	host     string
	kind     uint16
	entry    bool
}

type previewRRSet struct {
	ips []netip.Addr
	ttl map[string]uint32
	err error
}

type previewDNSFlight struct {
	done     chan struct{}
	answer   previewRRSet
	expires  time.Time
	canceled bool
}

type previewBatchDNS struct {
	mu      sync.Mutex
	entries map[previewDNSQuestion]*previewDNSFlight
}

// 逐上游、逐地址族合并查询；入口与引导分开，不能跨上游拼装 TTL 或复用不完整的合并结果。
// 完整 RRset 按最短有效期整体过期，缺少 TTL（如系统 DNS）、零 TTL 和失败只合并正在进行的查询。
func (batch *previewBatchDNS) lookup(ctx context.Context, q previewDNSQuestion, query func() previewRRSet) previewRRSet {
	if batch == nil {
		return query()
	}
	q.host = strings.ToLower(q.host)
	for {
		if err := ctx.Err(); err != nil {
			return previewRRSet{err: err}
		}
		batch.mu.Lock()
		start := time.Now()
		if prev := batch.entries[q]; prev != nil && (prev.expires.IsZero() || start.Before(prev.expires)) {
			batch.mu.Unlock()
			select {
			case <-ctx.Done():
				return previewRRSet{err: ctx.Err()}
			case <-prev.done:
				// 首个请求的 AAAA 等待或网络预算耗尽，仍有预算的节点继续独立争取解析机会。
				if prev.canceled {
					continue
				}
				return prev.answer
			}
		}
		if batch.entries == nil {
			batch.entries = make(map[previewDNSQuestion]*previewDNSFlight)
		}
		// 容量检查前删除同一查询的过期项，确保缓存已满时仍可更新该记录。
		delete(batch.entries, q)
		// 对超大订阅限制保留的上游应答数，不以容量为由丢弃 DNS 查询。
		if len(batch.entries) >= 4096 {
			batch.mu.Unlock()
			return query()
		}
		flight := &previewDNSFlight{done: make(chan struct{})}
		batch.entries[q] = flight
		batch.mu.Unlock()

		answer := query()
		ttl := ^uint32(0)
		if q.entry {
			ttl = maxEntryTTLSeconds
		}
		for _, ip := range answer.ips {
			ttl = min(ttl, answer.ttl[ip.String()])
		}
		batch.mu.Lock()
		flight.answer = answer
		flight.canceled = ctx.Err() != nil
		if !flight.canceled && answer.err == nil && len(answer.ips) > 0 && ttl > 0 {
			flight.expires = start.Add(time.Duration(ttl) * time.Second)
		} else {
			delete(batch.entries, q)
		}
		close(flight.done)
		batch.mu.Unlock()
		return answer
	}
}

func (q previewDNSQuestion) exchange(ctx context.Context, bootstrap previewLookup) previewRRSet {
	if q.endpoint.network == "system" {
		// 可用地址已在本批次准备时展开。保留的占位只代表系统尚未提供上游，
		// 不能再调用 Go 默认解析器（可能指向 VPN 本身或已过期的系统配置）。
		return previewRRSet{err: errors.New("当前网络没有可用的系统 DNS")}
	}
	message := new(D.Msg)
	message.SetQuestion(D.Fqdn(q.host), q.kind)
	response, err := exchangeEntryRRSet(ctx, message, func(work context.Context, request *D.Msg) (*D.Msg, error) {
		return exchangePreviewDNS(work, q.endpoint, bootstrap, request, nil)
	})
	result := previewRRSet{err: err}
	if err == nil && response != nil && (response.Rcode == D.RcodeServerFailure || response.Rcode == D.RcodeRefused) {
		result.err = fmt.Errorf("DNS %s", D.RcodeToString[response.Rcode])
	}
	if err == nil && response != nil && response.Rcode == D.RcodeSuccess {
		if answer, _ := entryReferenceAnswerValues(message, response, nil, !q.entry); answer != nil {
			for _, addr := range answer.Addresses {
				result.ips = append(result.ips, netip.MustParseAddr(addr))
			}
		}
		if q.entry {
			result.ttl = entryResponseTTLs(message, response)
		} else {
			// 引导 DNS 的服务器域名不属于节点入口，保持上游原始有效期。
			result.ttl = responseTTLs(message, response, ^uint32(0))
		}
	}
	return result
}
