package coreadapter

import (
	"context"
	"github.com/metacubex/mihomo/component/resolver"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"
)

// 官方上游和缓存日志通过订阅异步抵达；仅在测试中等待对应事件，不让业务请求等待观测。
func waitDNSRecord(t *testing.T, e *Engine, domain, kind, source string) DNSRecord {
	t.Helper()
	until := time.Now().Add(time.Second)
	for {
		for _, row := range e.dnsRecordsCopy() {
			if row.Domain == domain && row.Type == kind && row.Source == source {
				return row
			}
		}
		if time.Now().After(until) {
			t.Fatalf("DNS事件缺失 %s %s %s：%+v", domain, kind, source, e.dnsRecordsCopy())
		}
		time.Sleep(time.Millisecond)
	}
}

func TestOfficialDNSReplyAndCacheLogsKeepSeparateProvenance(t *testing.T) {
	for _, sample := range []struct {
		line, source string
		cached       bool
	}{
		{"[DNS] resolver.invalid --> [192.0.2.10 192.0.2.11] A from https://resolver.invalid/dns-query?key=secret", "upstream", false},
		{"[DNS] cache hit resolver.invalid --> [192.0.2.10 192.0.2.11] A, expire at 2026-01-01 10:00:00", "cache", true},
	} {
		row, ok := dnsTransportObservation(sample.line, time.Now())
		if !ok || row.Source != sample.source || row.Cached != sample.cached || row.Initiator != dnsInitiatorOther || len(row.Answers) != 2 || row.Rcode != "" || strings.Contains(row.Upstream, "secret") {
			t.Fatalf("%+v %v", row, ok)
		}
	}
	for _, line := range []string{"[DNS] resolve resolver.invalid A from 127.0.0.1:53", "[DNS] resolver.invalid --> [bogus] A from 127.0.0.1:53", "[DNS] cache hit resolver.invalid --> [192.0.2.10] A from 127.0.0.1:53"} {
		if _, ok := dnsTransportObservation(line, time.Now()); ok {
			t.Fatalf("误认未完成查询：%s", line)
		}
	}
}

// 阻塞返回模拟旧解析器还在收到 UDP 答案，重连后不能记入新代次或提交给新订阅的 DoH。
type lateResolver struct {
	resolver.Resolver
	started chan struct{}
	release chan struct{}
}

func (l *lateResolver) LookupIPv4(context.Context, string) ([]netip.Addr, error) {
	close(l.started)
	<-l.release
	return []netip.Addr{netip.MustParseAddr("198.18.2.66")}, nil
}
func TestLateNodeLookupCannotPublishIntoNewConfig(t *testing.T) {
	e := NewEngine()
	installDNSRecorder(e)
	old, current := &dnsResolverScope{}, &dnsResolverScope{}
	e.setDNSResolverScope(old)
	base := &lateResolver{started: make(chan struct{}), release: make(chan struct{})}
	observed := observedResolver{Resolver: base, owner: e, scope: old, initiator: dnsInitiatorProxy}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); _, _ = observed.LookupIPv4(context.Background(), "old-private.test") }()
	<-base.started
	e.setDNSResolverScope(current)
	close(base.release)
	wg.Wait()
	// 第二个用例模拟回调通过第一次检查后，调度器在最终提交前切换了配置。
	e.appendDNSRecord(DNSRecord{scope: old, Initiator: dnsInitiatorProxy, Domain: "late-commit.test", Type: "A", Source: "lookup", Answers: []string{"198.18.2.66"}})
	if rows := e.dnsRecordsCopy(); len(rows) != 0 {
		t.Fatal(rows)
	}
}
