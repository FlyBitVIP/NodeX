package coreadapter

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
	D "github.com/miekg/dns"
)

func ttlEntryDNSFixture(t *testing.T, generation *atomic.Int32, offsets []int) (string, *atomic.Int32) {
	t.Helper()
	socket, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var count atomic.Int32
	s := D.Server{PacketConn: socket, Handler: D.HandlerFunc(func(w D.ResponseWriter, q *D.Msg) {
		reply := new(D.Msg)
		reply.SetReply(q)
		h := q.Question[0]
		if h.Qtype == D.TypeA {
			count.Add(1)
			for _, offset := range offsets {
				ip := fmt.Sprintf("127.0.0.%d", int(generation.Load())+offset)
				// 即使上游给出 5 分钟的 TTL，入口缓存 10 秒后也应重新解析。
				reply.Answer = append(reply.Answer, &D.A{Hdr: D.RR_Header{Name: h.Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 300}, A: net.ParseIP(ip)})
			}
		}
		_ = w.WriteMsg(reply)
	})}
	go func() { _ = s.ActivateAndServe() }()
	t.Cleanup(func() { _ = s.Shutdown() })
	return socket.LocalAddr().String(), &count
}

// 仅控制拨号器末端的延迟，地址解析和 TCP 竞速由 Mihomo 执行。
// 五路全部发起后放行第五路；第一路稍后也可以成功，但不能抢占第五路。
func TestOfficialNodeTCPChoosesFirstCompletionAcrossFiveAddresses(t *testing.T) {
	var generation atomic.Int32
	ns, _ := ttlEntryDNSFixture(t, &generation, []int{1, 2, 3, 4, 5})
	first := serveEntryProxy(t, "127.0.0.1", 0)
	port := first.Addr().(*net.TCPAddr).Port
	serveEntryProxy(t, "127.0.0.5", port)
	featureEngine(t, fmt.Sprintf("tcp-concurrent: true\nipv6: false\ndns: {enable: true, nameserver: ['%s']}\nproxies: [{name: Race, type: http, server: five-valid.test, port: %d}]\nrules: ['MATCH,Race']", ns, port))
	var count atomic.Int32
	allStarted, releaseSlow := make(chan struct{}), make(chan struct{})
	release := sync.OnceFunc(func() { close(releaseSlow) })
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var dialerFinished sync.WaitGroup
	dialerFinished.Add(5)
	wire := dialer.NetDialerFunc(func(ctx context.Context, network, address string) (net.Conn, error) {
		defer dialerFinished.Done()
		if count.Add(1) == 5 {
			close(allStarted)
		}
		select {
		case <-allStarted:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		host, _, _ := net.SplitHostPort(address)
		if host == "127.0.0.1" {
			select {
			case <-releaseSlow:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	})
	conn, err := dialer.DialContext(ctx, "tcp4", net.JoinHostPort("five-valid.test", strconv.Itoa(port)), dialer.WithNetDialer(wire))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if count.Load() != 5 || conn.RemoteAddr().(*net.TCPAddr).IP.String() != "127.0.0.5" {
		t.Fatalf("未由最先完成的第五个地址获选：%v", conn.RemoteAddr())
	}
	release()
	dialerFinished.Wait()
}

// HTTP 节点完成 CONNECT 握手后返回监听地址，
// 以响应正文确认实际承载流量的入口。
func serveEntryProxy(t *testing.T, ip string, port int) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp4", net.JoinHostPort(ip, strconv.Itoa(port)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(3 * time.Second))
				r := bufio.NewReader(c)
				req, err := http.ReadRequest(r)
				if err != nil || req.Method != http.MethodConnect {
					return
				}
				_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
				if _, err = http.ReadRequest(r); err != nil {
					return
				}
				_, _ = fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", len(ip), ip)
			}()
		}
	}()
	return l
}

func TestEntryTTLBoundForBothFamiliesAndPreview(t *testing.T) {
	for _, family := range []uint16{D.TypeA, D.TypeAAAA} {
		for _, wire := range []uint32{0, 3, 10, 300} {
			q := new(D.Msg).SetQuestion("entry.test.", family)
			answer := new(D.Msg).SetReply(q)
			ip := "192.0.2.1"
			if family == D.TypeAAAA {
				ip = "2001:db8::1"
			}
			for _, text := range []string{fmt.Sprintf("entry.test. %d IN CNAME next.test.", wire),
				fmt.Sprintf("next.test. 600 IN %s %s", D.Type(family), ip)} {
				rr, err := D.NewRR(text)
				if err != nil {
					t.Fatal(err)
				}
				answer.Answer = append(answer.Answer, rr)
			}
			if ttl, ok := entryResponseTTLs(q, answer)[ip]; !ok || ttl != min(wire, 10) {
				t.Fatalf("入口 TTL %s: %d -> %d", ip, wire, ttl)
			}
			for _, entry := range []bool{true, false} {
				batch := &previewBatchDNS{}
				key := previewDNSQuestion{host: "entry.test", kind: family, entry: entry}
				start := time.Now()
				batch.lookup(context.Background(), key, func() previewRRSet {
					return previewRRSet{ips: []netip.Addr{netip.MustParseAddr(ip)}, ttl: map[string]uint32{ip: wire}}
				})
				item := batch.entries[key]
				if wire == 0 {
					if item != nil {
						t.Fatal("零 TTL 不得缓存")
					}
					continue
				}
				want := wire
				if entry {
					want = min(wire, 10)
				}
				window := time.Duration(want) * time.Second
				if item == nil || item.expires.Before(start.Add(window)) || item.expires.After(time.Now().Add(window)) {
					t.Fatalf("停核解析有效期错误: %s entry=%v ttl=%d", ip, entry, wire)
				}
			}
		}
	}
}

func TestNodeEntrypointFiveIPsTenSecondTTLAndLiveFailover(t *testing.T) {
	var generation atomic.Int32
	ns1, queries1 := ttlEntryDNSFixture(t, &generation, []int{1, 2, 3})
	ns2, queries2 := ttlEntryDNSFixture(t, &generation, []int{3, 4, 5})
	fake, _ := revisionDNS(t, []string{"198.18.0.9"}, nil, 0)
	ordinary, ordinaryQueries := revisionDNS(t, []string{"192.0.2.98"}, nil, 0)
	first := serveEntryProxy(t, "127.0.0.1", 0)
	port := first.Addr().(*net.TCPAddr).Port
	e := featureEngine(t, fmt.Sprintf("tcp-concurrent: true\nipv6: false\ndns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: ['%s','%s','%s']}\nproxies: [{name: Entry, type: http, server: five-ips.test, port: %d, ip-version: ipv4}]\nrules: ['MATCH,Entry']", ordinary, ns1, ns2, fake, port))
	proxy, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", e.port))
	client := http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy), DisableKeepAlives: true}, Timeout: 3 * time.Second}
	request := func(want string) {
		t.Helper()
		resp, err := client.Get("http://service.test/test")
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil || string(data) != want {
			t.Fatalf("业务连接期望 %s，实际 %s (%v)", want, data, err)
		}
		t.Logf("普通节点请求由 %s 接收", want)
	}
	checkDNS := func(offset int, cached bool) {
		t.Helper()
		raw, err := e.queryDNS(`{"domain":"five-ips.test","type":"A"}`)
		if err != nil {
			t.Fatal(err)
		}
		row := raw.(DNSRecord)
		var want []string
		for i := 1; i <= 5; i++ {
			ip := fmt.Sprintf("127.0.0.%d", offset+i)
			want = append(want, ip)
			if row.TTL[ip] == 0 || row.TTL[ip] > 10 {
				t.Fatalf("TTL 缺失 %s: %+v", ip, row)
			}
			var sources []string
			if i <= 3 {
				sources = append(sources, "udp://"+ns1)
			}
			if i >= 3 {
				sources = append(sources, "udp://"+ns2)
			}
			slices.Sort(sources)
			if !slices.Equal(row.Upstreams[ip], sources) {
				t.Fatalf("来源不符 %s: %+v", ip, row)
			}
		}
		slices.Sort(want)
		slices.Sort(row.Answers)
		if !slices.Equal(row.Answers, want) || row.Cached != cached {
			t.Fatalf("缓存或地址不符：%+v", row)
		}
		t.Logf("DNS 地址 %v，TTL %v，上游 %v", row.Answers, row.TTL, row.Upstreams)
	}
	start := time.Now()
	checkDNS(0, false)
	request("127.0.0.1")
	_ = first.Close()
	second := serveEntryProxy(t, "127.0.0.5", port)
	request("127.0.0.5") // TTL 尚未到期，原连接入口已关闭，必须在同一份应答中换用备选。
	checkDNS(0, true)
	if queries1.Load() != 1 || queries2.Load() != 1 {
		t.Fatal("同一代缓存被重复查询")
	}
	generation.Store(10)
	time.Sleep(time.Until(start.Add(10*time.Second + 200*time.Millisecond)))
	_ = second.Close()
	serveEntryProxy(t, "127.0.0.14", port)
	request("127.0.0.14") // 第一个 TTL 过期后的全新业务拨号必须已经使用新的五个地址。
	checkDNS(10, true)
	if queries1.Load() != 2 || queries2.Load() != 2 || ordinaryQueries.Load() != 0 {
		t.Fatal("入口 DNS 策略或刷新次数有误", queries1.Load(), queries2.Load(), ordinaryQueries.Load())
	}
	diag := currentRPCDiagnosis(t, e, "Entry", "http://service.test/test")
	if diag.Status != "success" || len(diag.Steps) < 2 || len(diag.Steps[0].Addresses) != 5 || len(diag.Steps[0].Resolution.Upstreams) != 5 || len(diag.Steps[1].ConnectionAttempts) != 5 || diag.Steps[1].ActualAddress != net.JoinHostPort("127.0.0.14", strconv.Itoa(port)) {
		t.Fatalf("诊断未展示新的五个结果、来源或实际 TCP 胜者：%+v", diag)
	}
}

func TestNodeDNSWaitsForSlowerConfiguredRRsetAfterEmptyAndPositiveReplies(t *testing.T) {
	fast, _ := stagedEntryDNS(t, func(int32) []string { return []string{"192.0.2.11"} })
	empty, _ := stagedEntryDNS(t, func(int32) []string { return nil })
	slow, _ := stagedEntryDNS(t, func(int32) []string {
		time.Sleep(1650 * time.Millisecond)
		return []string{"192.0.2.12", "192.0.2.13"}
	})
	e := featureEngine(t, fmt.Sprintf("dns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: ['%s','%s','%s']}\nproxies: [{name: SlowRR, type: http, server: slow-rr.test, port: 443}]\nrules: ['MATCH,SlowRR']", fast, empty, fast, slow))
	raw, err := e.queryDNS(`{"domain":"slow-rr.test","type":"A","timeout":4000}`)
	if err != nil {
		t.Fatal(err)
	}
	row := raw.(DNSRecord)
	slices.Sort(row.Answers)
	if !slices.Equal(row.Answers, []string{"192.0.2.11", "192.0.2.12", "192.0.2.13"}) || !slices.Equal(row.Upstreams["192.0.2.13"], []string{"udp://" + slow}) {
		t.Fatalf("慢上游在合理预算内返回的记录不应被空应答或快上游截断：%+v", row)
	}
}
