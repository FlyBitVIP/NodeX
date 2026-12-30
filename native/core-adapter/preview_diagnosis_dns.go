package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strings"
	"time"
)

type previewDiagnosticDNSLookupKey struct{}
type previewDiagnosisAnswersKey struct{}

type previewDiagnosisAnswers struct {
	host     string
	families [2][]netip.Addr
	errors   [2]error
}

func (answers *previewDiagnosisAnswers) lookup(host, family string) ([]netip.Addr, error) {
	if family == "ip4" && len(answers.families[0]) > 0 {
		return slices.Clone(answers.families[0]), nil
	}
	if family == "ip6" && len(answers.families[1]) > 0 {
		return slices.Clone(answers.families[1]), nil
	}
	if family == "ip" {
		ips := append(slices.Clone(answers.families[0]), answers.families[1]...)
		if len(ips) > 0 {
			return ips, nil
		}
	}
	if family != "ip6" && answers.errors[0] != nil {
		return nil, answers.errors[0]
	}
	if family != "ip4" && answers.errors[1] != nil {
		return nil, answers.errors[1]
	}
	return nil, &net.DNSError{Name: host, Err: "入口 DNS 未返回该地址族的 IP", IsNotFound: true}
}

// 收齐 A 和 AAAA 应答后统一交给拨号器，地址族限制仅在拨号时生效。
func resolvePreviewDiagnosisDNS(ctx context.Context, lookup previewLookup, host string, live *diagnosisRun) (context.Context, *DiagnosisStep, error) {
	if lookup == nil {
		return ctx, nil, nil // IP 字面量没有 DNS 查询阶段。
	}
	started := time.Now()
	domain := strings.TrimSuffix(host, ".")
	live.record(DiagnosisStep{ID: "entry_dns", Status: "running", Message: "正在解析入口域名的 A 和 AAAA 记录",
		Resolution: &EntryResolution{Domain: domain, Source: "resolver", Addresses: []string{}}})
	families := [...]string{"ip4", "ip6"}
	recordTypes := [...]string{"A", "AAAA"}
	type familyAnswer struct {
		family int
		ips    []netip.Addr
		err    error
	}
	answers := make(chan familyAnswer, len(families))
	queryCtx := context.WithValue(ctx, previewDiagnosticDNSLookupKey{}, true)
	for family, network := range families {
		go func() {
			ips, err := lookup(queryCtx, network, host)
			answers <- familyAnswer{family: family, ips: ips, err: err}
		}()
	}
	var received [len(families)]*familyAnswer
	for range families {
		select {
		case answer := <-answers:
			received[answer.family] = &answer
		default:
			select {
			case answer := <-answers:
				received[answer.family] = &answer
			case <-ctx.Done():
			}
		}
	}
	resolution := &EntryResolution{Domain: domain, Source: "resolver", Addresses: []string{}}
	staged := &previewDiagnosisAnswers{host: entryDomainKey(host)}
	for index, answer := range received {
		if answer == nil {
			staged.errors[index] = ctx.Err()
			resolution.FailedTypes = append(resolution.FailedTypes, recordTypes[index])
			continue
		}
		staged.errors[index] = answer.err
		var dnsErr *net.DNSError
		if answer.err != nil && (!errors.As(answer.err, &dnsErr) || !dnsErr.IsNotFound) {
			resolution.FailedTypes = append(resolution.FailedTypes, recordTypes[index])
		}
		for _, ip := range answer.ips {
			ip = ip.Unmap()
			if !ip.IsValid() || (index == 0) != ip.Is4() || entryMapped(ip, nil) || ip.IsUnspecified() || slices.Contains(staged.families[index], ip) {
				continue
			}
			staged.families[index] = append(staged.families[index], ip)
			resolution.Addresses = append(resolution.Addresses, ip.String())
		}
	}
	if observer, _ := ctx.Value(previewDNSDiagnosticKey{}).(*previewDNSDiagnostic); observer != nil {
		observer.mu.Lock()
		resolution.Upstreams, resolution.TTL = visibleAnswerMetadata(resolution.Addresses, observer.sources, observer.ttl)
		byResolver := make(diagnosisResolverAnswers)
		byResolver.mergeVisible(observer.byResolver.results(0), resolution.Addresses)
		resolution.Resolvers = byResolver.results(0)
		observer.mu.Unlock()
	}
	elapsed := time.Since(started).Milliseconds()
	step := DiagnosisStep{ID: "entry_dns", Status: "ok", Message: "已完成入口 DNS 解析", Source: resolution.Source,
		Addresses: resolution.Addresses, Resolution: resolution, DelayMS: &elapsed}
	if len(resolution.Addresses) == 0 {
		step.Status, step.Message, step.EntryAddressUnavailable = "error", "入口 DNS 未返回可用 IP", true
	}
	live.record(step)
	if step.Status == "error" {
		return ctx, &step, errors.New(step.Message)
	}
	return context.WithValue(ctx, previewDiagnosisAnswersKey{}, staged), &step, nil
}
