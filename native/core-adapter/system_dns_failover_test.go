package coreadapter

import (
	"context"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
	"go.yaml.in/yaml/v3"
)

func TestSystemDNSNodeLookupSurvivesUpstreamFailure(t *testing.T) {
	want := netip.MustParseAddr("192.0.2.9")
	for _, mode := range []string{"Mihomo", "离线测速"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			failed := make(chan struct{})
			var firstFailure sync.Once
			bad := previewDNSFixture(t, "udp", func(w D.ResponseWriter, query *D.Msg) {
				answer := new(D.Msg).SetRcode(query, D.RcodeServerFailure)
				_ = w.WriteMsg(answer)
				firstFailure.Do(func() { close(failed) })
			})
			good := previewDNSFixture(t, "udp", func(w D.ResponseWriter, query *D.Msg) {
				// 让故障上游先应答，验证 SERVFAIL 不会阻止健康上游的结果返回。
				select {
				case <-failed:
				case <-ctx.Done():
					return
				}
				question := query.Question[0]
				answer := new(D.Msg).SetReply(query)
				answer.Answer = []D.RR{&D.A{
					Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 30},
					A:   net.IP(want.AsSlice()),
				}}
				_ = w.WriteMsg(answer)
			})
			rawDNS := map[string]any{
				"enable":                  true,
				"nameserver":              []any{good},
				"default-nameserver":      []any{good},
				"proxy-server-nameserver": []any{"system"},
			}
			if err := overlaySystemDNS(rawDNS, []string{bad, good}); err != nil {
				t.Fatal(err)
			}
			raw := map[string]any{"dns": rawDNS}
			const host = "node-dns-failure.invalid"
			var ips []netip.Addr
			var err error
			if mode == "Mihomo" {
				data, marshalErr := yaml.Marshal(raw)
				if marshalErr != nil {
					t.Fatal(marshalErr)
				}
				cfg, parseErr := parseCoreConfig(data)
				if parseErr != nil {
					t.Fatal(parseErr)
				}
				resolvers := dns.NewResolver(dns.Config{
					Main:        cfg.DNS.NameServer,
					Default:     cfg.DNS.DefaultNameserver,
					ProxyServer: cfg.DNS.ProxyServerNameserver,
				})
				ips, err = resolvers.ProxyResolver.LookupIPv4(ctx, host)
			} else {
				lookup, buildErr := previewDNSLookup(raw)
				if buildErr != nil {
					t.Fatal(buildErr)
				}
				ips, err = lookup(ctx, "ip4", host)
			}
			if err != nil || len(ips) != 1 || ips[0] != want {
				t.Fatalf("健康 DNS 应返回 %s，实际结果 %v，错误 %v", want, ips, err)
			}
		})
	}
}
