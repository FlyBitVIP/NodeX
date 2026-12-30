package coreadapter

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	D "github.com/miekg/dns"
)

func diagnosticRRSet(t *testing.T, ttl uint32, addresses []string) string {
	t.Helper()
	socket, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &D.Server{PacketConn: socket, Handler: D.HandlerFunc(func(w D.ResponseWriter, q *D.Msg) {
		reply := new(D.Msg).SetReply(q)
		question := q.Question[0]
		if question.Qtype == D.TypeA {
			for _, address := range addresses {
				reply.Answer = append(reply.Answer, &D.A{
					Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: ttl},
					A:   net.ParseIP(address),
				})
			}
		}
		_ = w.WriteMsg(reply)
	})}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	return socket.LocalAddr().String()
}

func TestDiagnosisReportsEachResolverRRSetWithItsOwnTTL(t *testing.T) {
	for _, mode := range []string{"running", "stopped"} {
		t.Run(mode, func(t *testing.T) {
			firstIPs := []string{"127.0.0.1", "127.0.0.2"}
			secondIPs := []string{"127.0.0.2", "127.0.0.3"}
			first := diagnosticRRSet(t, 5, firstIPs)
			second := diagnosticRRSet(t, 55, secondIPs)
			upstream, _ := startSocksUpstream(t)
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
			defer target.Close()
			const domain = "resolver.answers.test"
			config := fmt.Sprintf("ipv6: false\ndns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: ['%s', '%s']}\nproxies: [{name: Probe, type: socks5, server: %s, port: %d}]\nrules: ['MATCH,DIRECT']", first, first, second, domain, upstream.Port)
			var result NodeDiagnosis
			if mode == "running" {
				result = currentRPCDiagnosis(t, featureEngine(t, config), "Probe", target.URL)
			} else {
				result = stoppedDiagnosis(t, previewEngine(t), nodeDiagnosisOptions{Config: config, Name: "Probe", URL: target.URL, Timeout: 2500, RequestID: "resolver-results"})
			}
			if result.Status != "success" || len(result.Steps) < 2 {
				t.Fatal(result)
			}
			resolution := result.Steps[0].Resolution
			if resolution == nil || resolution.Domain != domain || len(resolution.Resolvers) != 2 {
				t.Fatalf("入口域名或解析来源缺失：%+v", resolution)
			}
			merged := slices.Clone(resolution.Addresses)
			slices.Sort(merged)
			if !slices.Equal(merged, []string{"127.0.0.1", "127.0.0.2", "127.0.0.3"}) {
				t.Fatalf("拨号使用的并集不正确：%v", merged)
			}
			for _, want := range []struct {
				upstream string
				ttl      uint32
				ips      []string
			}{{"udp://" + first, 5, firstIPs}, {"udp://" + second, 10, secondIPs}} {
				index := slices.IndexFunc(resolution.Resolvers, func(group EntryDNSResolverResult) bool { return group.Upstream == want.upstream })
				if index < 0 || len(resolution.Resolvers[index].Answers) != len(want.ips) {
					t.Fatalf("没有保留 %s 的全部地址：%+v", want.upstream, resolution.Resolvers)
				}
				for j, answer := range resolution.Resolvers[index].Answers {
					if answer.Address != want.ips[j] || answer.TTL == nil || *answer.TTL > want.ttl || *answer.TTL+2 < want.ttl {
						t.Fatalf("%s 第 %d 条应答的 IP 或 TTL 不准确：%+v", want.upstream, j+1, answer)
					}
				}
			}
		})
	}
}
