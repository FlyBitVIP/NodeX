package coreadapter

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	D "github.com/miekg/dns"
)

func previewDNSAnswer(w D.ResponseWriter, query *D.Msg) {
	answer := new(D.Msg)
	answer.SetReply(query)
	for _, question := range query.Question {
		if question.Qtype == D.TypeA {
			answer.Answer = append(answer.Answer, &D.A{Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 30}, A: net.ParseIP("127.0.0.1")})
		}
		if question.Qtype == D.TypeAAAA {
			answer.Answer = append(answer.Answer, &D.AAAA{Hdr: D.RR_Header{Name: question.Name, Rrtype: D.TypeAAAA, Class: D.ClassINET, Ttl: 30}, AAAA: net.ParseIP("2001:db8::1")})
		}
	}
	_ = w.WriteMsg(answer)
}

func previewDNSFixture(t *testing.T, network string, handler D.HandlerFunc) string {
	t.Helper()
	server := &D.Server{Handler: handler}
	var address string
	if network == "udp" {
		packet, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		server.PacketConn, address = packet, packet.LocalAddr().String()
	} else {
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		server.Listener, address = listener, listener.Addr().String()
	}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	return address
}

func TestPreviewDNSPrivateBootstrapAndFamilies(t *testing.T) {
	var queries atomic.Int32
	address := previewDNSFixture(t, "udp", func(w D.ResponseWriter, m *D.Msg) {
		queries.Add(1)
		// AAAA 应答先返回时，解析结果仍应包含随后返回的 IPv4 地址。
		if m.Question[0].Qtype == D.TypeA {
			time.Sleep(15 * time.Millisecond)
		}
		previewDNSAnswer(w, m)
	})
	_, port, _ := net.SplitHostPort(address)
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{
		"proxy-server-nameserver": []any{"udp://resolver.preview.invalid:" + port + "#DIRECT"},
		"default-nameserver":      []any{address},
		// 明确的入口上游不应受无关目标域名的分流配置阻挡。
		"nameserver-policy": map[string]any{"example.invalid": []any{"https://example.invalid/dns-query"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ips, err := lookup(ctx, "ip", "node.preview.invalid")
	if err != nil {
		t.Fatal(err)
	}
	if len(ips) != 2 || ips[0] != netip.MustParseAddr("127.0.0.1") || ips[1] != netip.MustParseAddr("2001:db8::1") {
		t.Fatalf("丢失双栈候选：%v", ips)
	}
	if queries.Load() < 4 {
		t.Fatalf("没有通过私有上游完成引导和入口查询：%d", queries.Load())
	}
}

func TestPreviewDiagnosisMergesAllEntryDNSAnswersWithSources(t *testing.T) {
	first, _ := revisionDNS(t, []string{"192.0.2.1", "192.0.2.2", "192.0.2.3"}, nil, 0)
	second, _ := revisionDNS(t, []string{"192.0.2.3", "192.0.2.4", "192.0.2.5"}, nil, 0)
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{"proxy-server-nameserver": []any{first, second}}})
	if err != nil {
		t.Fatal(err)
	}
	const host = "preview.multi.test"
	run := &diagnosisRun{}
	observer := &previewDNSDiagnostic{host: host, live: run}
	ctx, cancel := context.WithTimeout(context.WithValue(context.Background(), previewDNSDiagnosticKey{}, observer), 3*time.Second)
	defer cancel()
	_, step, err := resolvePreviewDiagnosisDNS(ctx, lookup, host, run)
	if err != nil {
		t.Fatal(err)
	}
	resolved := step.Resolution
	if len(resolved.Addresses) != 5 || len(resolved.Upstreams) != 5 || len(resolved.TTL) != 5 {
		t.Fatalf("离线诊断没有返回完整五条应答、来源与 TTL：%+v", resolved)
	}
	shared := resolved.Upstreams["192.0.2.3"]
	if len(shared) != 2 || !slices.Contains(shared, "udp://"+first) || !slices.Contains(shared, "udp://"+second) {
		t.Fatalf("重复 IP 缺少实际应答的上游：%v", shared)
	}
}

func TestPreviewDNSTCPAndEncryptedTransports(t *testing.T) {
	address := previewDNSFixture(t, "tcp", previewDNSAnswer)
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{"nameserver": []any{"tcp://" + address + "#DIRECT"}}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if ips, err := lookup(ctx, "ip4", "node.preview.invalid"); err != nil || len(ips) != 1 {
		t.Fatalf("TCP DNS失败：%v %v", ips, err)
	}
	doh := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/dns-message" {
			w.WriteHeader(400)
			return
		}
		body, _ := io.ReadAll(r.Body)
		query := new(D.Msg)
		if query.Unpack(body) != nil {
			w.WriteHeader(400)
			return
		}
		answer := new(D.Msg)
		answer.SetReply(query)
		answer.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET}, A: net.ParseIP("127.0.0.1")}}
		wire, _ := answer.Pack()
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(wire)
	}))
	doh.Config.ErrorLog = log.New(io.Discard, "", 0)
	defer doh.Close()
	roots := x509.NewCertPool()
	roots.AddCert(doh.Certificate())
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dot := &D.Server{Listener: tls.NewListener(listener, doh.TLS.Clone()), Handler: D.HandlerFunc(previewDNSAnswer)}
	go func() { _ = dot.ActivateAndServe() }()
	defer dot.Shutdown()
	for _, source := range []string{"tls://" + listener.Addr().String() + "#DIRECT", doh.URL + "/dns-query#DIRECT"} {
		endpoints, err := previewDNSEndpoints([]any{source})
		if err != nil {
			t.Fatal(err)
		}
		query := new(D.Msg)
		query.SetQuestion("node.preview.invalid.", D.TypeA)
		// 仅给本次交换传递测试 CA，生产默认仍使用系统信任，不能修改系统证书库。
		answer, err := exchangePreviewDNS(ctx, endpoints[0], nil, query, &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: endpoints[0].name})
		if err != nil || len(answer.Answer) != 1 {
			t.Fatalf("加密DNS失败：%s %v", source, err)
		}
		if _, err = exchangePreviewDNS(ctx, endpoints[0], nil, query, nil); err == nil {
			t.Fatal("默认解析错误信任了自签证书")
		}
	}
}

func TestPreviewDNSReadyIPv4DoesNotWaitForLostAAAA(t *testing.T) {
	address := previewDNSFixture(t, "udp", func(w D.ResponseWriter, m *D.Msg) {
		if m.Question[0].Qtype == D.TypeA {
			previewDNSAnswer(w, m)
		}
	})
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{"nameserver": []any{address}}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	start := time.Now()
	ips, err := lookup(ctx, "ip", "node.preview.invalid")
	if err != nil || len(ips) != 1 || !ips[0].Is4() {
		t.Fatalf("有效IPv4被丢弃：%v %v", ips, err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("失联AAAA耗尽有效IPv4的节点测试预算")
	}
}

func TestPreviewDNSWinnerClosesLosingSocket(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted, closed := make(chan struct{}), make(chan struct{})
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		close(accepted)
		_, _ = io.Copy(io.Discard, conn)
		close(closed)
	}()
	address := previewDNSFixture(t, "udp", func(w D.ResponseWriter, m *D.Msg) {
		select {
		case <-accepted:
		case <-time.After(time.Second):
		}
		previewDNSAnswer(w, m)
	})
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{"nameserver": []any{"tcp://" + listener.Addr().String(), address}}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := lookup(ctx, "ip4", "node.preview.invalid"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("有效应答返回后，未关闭其他上游的待处理TCP连接")
	}
}

func TestPreviewDNSSharedTransportBudgetAndCancellation(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var active, maximum atomic.Int32
	var workers sync.WaitGroup
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			workers.Add(1)
			go func() {
				defer workers.Done()
				defer conn.Close()
				now := active.Add(1)
				defer active.Add(-1)
				for {
					old := maximum.Load()
					if now <= old || maximum.CompareAndSwap(old, now) {
						break
					}
				}
				_, _ = io.Copy(io.Discard, conn)
			}()
		}
	}()
	servers := make([]any, 16)
	for i := range servers {
		servers[i] = "tcp://" + listener.Addr().String()
	}
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{"nameserver": servers}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	if _, err := lookup(ctx, "ip", "node.preview.invalid"); err == nil {
		t.Fatal("无应答的DNS被误报成功")
	}
	_ = listener.Close()
	<-acceptDone
	done := make(chan struct{})
	go func() { workers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("取消后DNS连接未收回")
	}
	if maximum.Load() < 1 || maximum.Load() > 8 {
		t.Fatalf("实际DNS连接并发未受限：%d", maximum.Load())
	}
}

func TestPreviewDNSRejectsUnresolvedDependencies(t *testing.T) {
	for _, dns := range []map[string]any{
		{"nameserver": []any{"https://dns.preview.invalid/dns-query#Proxy"}},
		{"nameserver": []any{"quic://dns.preview.invalid"}},
		{"nameserver": []any{"tls://dns.preview.invalid:853"}, "default-nameserver": []any{"tcp://another.preview.invalid:53"}},
		{"nameserver": []any{"127.0.0.1:53"}, "respect-rules": true},
		{"proxy-server-nameserver": []any{"127.0.0.1:53"}, "respect-rules": "true"},
		{"nameserver": []any{"127.0.0.1:" + strconv.Itoa(65536)}},
		{"nameserver": "127.0.0.1"},
	} {
		if _, err := previewDNSLookup(map[string]any{"dns": dns}); err == nil {
			t.Fatalf("不支持的依赖被静默忽略：%v", dns)
		}
	}
}

func TestPreviewDNSRespectRulesUsesOnlyDedicatedEntryServers(t *testing.T) {
	var entryQueries, ordinaryQueries atomic.Int32
	entry := previewDNSFixture(t, "udp", func(w D.ResponseWriter, query *D.Msg) {
		entryQueries.Add(1)
		previewDNSAnswer(w, query)
	})
	ordinary := previewDNSFixture(t, "udp", func(w D.ResponseWriter, query *D.Msg) {
		ordinaryQueries.Add(1)
		answer := new(D.Msg)
		answer.SetRcode(query, D.RcodeServerFailure)
		_ = w.WriteMsg(answer)
	})
	lookup, err := previewDNSLookup(map[string]any{"dns": map[string]any{
		"respect-rules": true, "proxy-server-nameserver": []any{entry},
		"nameserver": []any{ordinary}, "fallback": []any{ordinary},
		"nameserver-policy": map[string]any{"+.preview.invalid": []any{ordinary}},
		"fallback-filter":   map[string]any{"domain": []any{"+.preview.invalid"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	ips, err := lookup(ctx, "ip", "node.preview.invalid")
	if err != nil || len(ips) != 2 || entryQueries.Load() != 2 || ordinaryQueries.Load() != 0 {
		t.Fatalf("未遵循核心专用入口DNS路径：ips=%v err=%v entry=%d ordinary=%d", ips, err, entryQueries.Load(), ordinaryQueries.Load())
	}
}
