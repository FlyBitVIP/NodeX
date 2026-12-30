package coreadapter

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestStoppedDiagnosisShowsAllResolvedIPsBeforeDialing(t *testing.T) {
	for _, fixture := range []struct {
		name     string
		family   string
		dnsIPv6  bool
		lateAAAA time.Duration
	}{
		{name: "dns-ipv6-disabled", dnsIPv6: false},
		{name: "ipv4-only-node", family: ", ip-version: ipv4", dnsIPv6: true},
		{name: "late-aaaa", dnsIPv6: true, lateAAAA: 400 * time.Millisecond},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			e := previewEngine(t)
			upstream, accepted := startSocksUpstream(t)
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
			defer target.Close()
			v4 := []string{"127.0.0.1", "127.0.0.2", "127.0.0.3"}
			v6 := []string{"2001:db8::1", "2001:db8::2"}
			dns, dnsQueries := revisionDNS(t, v4, v6, fixture.lateAAAA)
			cfg := fmt.Sprintf("ipv6: true\ndns: {ipv6: %t, proxy-server-nameserver: ['%s']}\nproxies: [{name: Local, type: socks5, server: entry.invalid, port: %d%s}]\nrules: ['MATCH,DIRECT']\n", fixture.dnsIPv6, dns, upstream.Port, fixture.family)
			report := stoppedDiagnosis(t, e, nodeDiagnosisOptions{Config: cfg, Name: "Local", URL: target.URL, Timeout: 2500, RequestID: fixture.name})
			if report.Status != "success" || accepted.Load() != 1 || !slices.ContainsFunc(report.Steps, func(step DiagnosisStep) bool {
				return step.ID == "entry_connect" && step.ActualAddress == upstream.String()
			}) {
				t.Fatalf("补充解析改变了实际连接：%+v", report)
			}
			all := append(slices.Clone(v4), v6...)
			if !slices.ContainsFunc(report.Steps, func(step DiagnosisStep) bool {
				return step.ID == "entry_dns" && step.Status == "ok" && slices.Equal(step.Addresses, all) && step.Resolution != nil &&
					slices.Equal(step.Resolution.Addresses, all)
			}) {
				t.Fatalf("未保留完整的真实 A 和 AAAA 应答：%+v", report)
			}
			if got := dnsQueries.Load(); got != 2 {
				t.Fatalf("入口应各查 A 和 AAAA 一次，实际查了 %d 次", got)
			}
			for _, step := range report.Steps {
				if step.ID == "entry_connect" && (fixture.family != "" || !fixture.dnsIPv6) {
					for _, attempt := range step.ConnectionAttempts {
						if attempt.Status != "not_observed" && (strings.Contains(attempt.Address, "[2001:") || strings.HasPrefix(attempt.Address, "2001:")) {
							t.Fatalf("禁用 IPv6 的节点实际尝试了 AAAA 地址：%+v", attempt)
						}
					}
				}
			}
		})
	}
}
