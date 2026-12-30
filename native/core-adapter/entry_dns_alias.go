package coreadapter

import (
	"context"
	"fmt"
	"net/netip"
	"strings"
	"time"

	D "github.com/miekg/dns"
)

func entryMessageAddresses(msg *D.Msg) []netip.Addr {
	var ips []netip.Addr
	if msg == nil || msg.Rcode != D.RcodeSuccess {
		return nil
	}
	for _, rr := range msg.Answer {
		switch addr := rr.(type) {
		case *D.A:
			if ip, ok := netip.AddrFromSlice(addr.A); ok {
				ips = append(ips, ip.Unmap())
			}
		case *D.AAAA:
			if ip, ok := netip.AddrFromSlice(addr.AAAA); ok {
				ips = append(ips, ip)
			}
		}
	}
	return ips
}

// 地址族同时查询；A 可用时按配置等待 AAAA，A 不可用时仍然等待可用的 IPv6。
func lookupNodeFamilies(ctx context.Context, wait time.Duration, query func(uint16) ([]netip.Addr, error)) ([]netip.Addr, error) {
	type result struct {
		ips []netip.Addr
		err error
	}
	v6 := make(chan result, 1)
	go func() {
		ips, err := query(D.TypeAAAA)
		v6 <- result{ips, err}
	}()
	v4, err := query(D.TypeA)
	var six result
	if len(v4) == 0 {
		select {
		case six = <-v6:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	} else {
		if wait <= 0 {
			wait = 100 * time.Millisecond
		}
		timer := time.NewTimer(wait)
		select {
		case six = <-v6:
		case <-timer.C:
		case <-ctx.Done():
		}
		timer.Stop()
	}
	if len(v4)+len(six.ips) > 0 {
		return append(v4, six.ips...), nil
	}
	if err != nil {
		return nil, err
	}
	return nil, six.err
}

// 部分递归 DNS 分两次返回 CNAME 和目标 RRset。只沿本次问题对应的别名链，
// 向同一配置上游补查，保留每一跳 TTL 和最终的全部 A/AAAA，避免拼入无关地址。
func exchangeEntryRRSet(ctx context.Context, q *D.Msg, exchange func(context.Context, *D.Msg) (*D.Msg, error)) (*D.Msg, error) {
	question := q.Question[0]
	cursor := strings.ToLower(question.Name)
	seen := map[string]bool{cursor: true}
	request := q.Copy()
	var chain []D.RR
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		reply, err := exchange(ctx, request)
		if err != nil {
			return nil, err
		}
		if reply == nil || len(reply.Question) != 1 || !strings.EqualFold(reply.Question[0].Name, cursor) ||
			reply.Question[0].Qtype != question.Qtype || reply.Question[0].Qclass != question.Qclass || reply.Truncated {
			return nil, fmt.Errorf("入口 DNS 未返回完整且匹配的应答")
		}
		aliases := make(map[string]*D.CNAME)
		for _, rr := range reply.Answer {
			if alias, ok := rr.(*D.CNAME); ok && alias.Hdr.Class == question.Qclass {
				aliases[strings.ToLower(alias.Hdr.Name)] = alias
			}
		}
		for alias := aliases[cursor]; alias != nil; alias = aliases[cursor] {
			cursor = strings.ToLower(alias.Target)
			if seen[cursor] || len(chain) >= 16 {
				return nil, fmt.Errorf("入口 DNS 返回循环或过长的 CNAME 链")
			}
			seen[cursor] = true
			chain = append(chain, alias)
		}
		result := new(D.Msg).SetReply(q)
		result.Rcode = reply.Rcode
		result.Answer = chain
		found := false
		for _, rr := range reply.Answer {
			h := rr.Header()
			if h.Rrtype == question.Qtype && h.Class == question.Qclass && strings.EqualFold(h.Name, cursor) {
				result.Answer = append(result.Answer, rr)
				found = true
			}
		}
		if found || result.Rcode != D.RcodeSuccess || strings.EqualFold(cursor, request.Question[0].Name) {
			return result, nil
		}
		// 服务器已明确给出否定应答和 SOA 时，目标在这一族没有地址。
		for _, rr := range reply.Ns {
			if _, ok := rr.(*D.SOA); ok {
				return result, nil
			}
		}
		request = q.Copy()
		request.Id = D.Id()
		request.Question[0].Name = cursor
	}
}
