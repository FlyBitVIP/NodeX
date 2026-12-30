package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http/httptrace"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
	C "github.com/metacubex/mihomo/constant"
)

type delayedDiagnosisPacketDialer struct {
	C.Dialer
	socket  net.PacketConn
	started chan struct{}
	resume  chan struct{}
}

func (d *delayedDiagnosisPacketDialer) ListenPacket(context.Context, string, string, netip.AddrPort) (net.PacketConn, error) {
	close(d.started)
	<-d.resume
	return d.socket, nil
}

func TestOnlineDiagnosisQUICClosesLateCandidate(t *testing.T) {
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	d := &delayedDiagnosisPacketDialer{socket: pc, started: make(chan struct{}), resume: make(chan struct{})}
	trace := &diagnosisQUICDialer{Dialer: d}
	remote := netip.MustParseAddrPort("127.0.0.1:443")
	result := make(chan error, 1)
	go func() {
		_, err := trace.ListenPacket(context.Background(), "udp", "", remote)
		result <- err
	}()
	// 模拟某个并发候选已开始拨号，但在其他候选完成诊断后才返回。
	<-d.started
	trace.close()
	close(d.resume)
	if err := <-result; !errors.Is(err, net.ErrClosed) {
		t.Fatalf("诊断结束后不应再接收迟到的套接字：%v", err)
	}
	if err := pc.SetDeadline(time.Now()); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("迟到的套接字没有关闭：%v", err)
	}
	if _, err := trace.ListenPacket(context.Background(), "udp", "", remote); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("诊断结束后不应再拨号：%v", err)
	}
}

func TestOnlineDiagnosisQUICPeerRequiresUnambiguousSocket(t *testing.T) {
	trace := &diagnosisQUICDialer{Dialer: dialer.NewDialer()}
	var sockets []net.PacketConn
	var peers []string
	for _, host := range []string{"127.0.0.1", "127.0.0.2"} {
		server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(host)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = server.Close() })
		peer := server.LocalAddr().(*net.UDPAddr)
		socket, err := trace.ListenPacket(context.Background(), "udp", "", peer.AddrPort())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = socket.Close() })
		_ = socket.SetDeadline(time.Now().Add(time.Second))
		_ = server.SetDeadline(time.Now().Add(time.Second))
		var packet [1]byte
		if _, err = socket.WriteTo(packet[:], peer); err != nil {
			t.Fatal(err)
		}
		_, client, err := server.ReadFromUDP(packet[:])
		if err != nil {
			t.Fatal(err)
		}
		if _, err = server.WriteToUDP(packet[:], client); err != nil {
			t.Fatal(err)
		}
		if _, _, err = socket.ReadFrom(packet[:]); err != nil {
			t.Fatal(err)
		}
		sockets, peers = append(sockets, socket), append(peers, peer.String())
	}
	if trace.diagnosisQUICPeer(true) != "" || trace.diagnosisQUICPeer(false) != "" {
		t.Fatal("两个 UDP 对端均有应答时不能任选一个作为本次 TLS 对端")
	}
	_ = sockets[0].Close()
	if trace.diagnosisQUICPeer(true) != peers[1] || trace.diagnosisQUICPeer(false) != "" {
		t.Fatal("成功流应对应仍打开的唯一 socket，失败原因不能由关闭顺序推断")
	}
	trace.close()
	for _, socket := range sockets {
		if err := socket.SetDeadline(time.Now()); !errors.Is(err, net.ErrClosed) {
			t.Fatalf("诊断结束后套接字未同步关闭：%v", err)
		}
	}
}

func TestOnlineDiagnosisQUICHandshakePeer(t *testing.T) {
	for _, kind := range []string{"hysteria2", "tuic"} {
		for _, validPin := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/trusted=%t", kind, validPin), func(t *testing.T) {
				var obfs []string
				if kind == "hysteria2" {
					obfs = []string{"fixture-salamander"}
				}
				f := newPreviewQUICFixtureOn(t, kind, "udp4", obfs...)
				dns, _ := revisionDNS(t, []string{"127.0.0.1"}, nil, 0)
				config := strings.Replace(f.configuration(dns, "fixture-password"), "dns: {", "dns: {enable: true, ", 1)
				wantStatus, wantTLS := "success", "ok"
				if !validPin {
					config = strings.Replace(config, f.pin, strings.Repeat("0", 64), 1)
					wantStatus, wantTLS = "error", "error"
				}
				e := featureEngine(t, config)
				opt := nodeDiagnosisOptions{Name: "QUIC", RequestID: "online-quic-peer", URL: "http://target.invalid/generate_204", Timeout: 3500}
				if reply := featureCall(t, e, "core.nodeDiagnosis", opt); !reply.OK {
					t.Fatal(reply.Error)
				}
				report := readProgress(t, e, opt.RequestID, func(r NodeDiagnosis) bool { return r.Status != "running" })
				want := f.socket.LocalAddr().String()
				if report.Status != wantStatus || !slices.ContainsFunc(report.Steps, func(step DiagnosisStep) bool {
					return step.ID == "node_tls" && step.Status == wantTLS && step.HandshakeAddress != nil && *step.HandshakeAddress == want
				}) || (f.requests.Load() == 1) != validPin {
					t.Fatalf("在线 QUIC 握手应对应实际服务端 %s：%+v", want, report)
				}
				assertPreviewQUICPortsReleased(t, f.socket)
			})
		}
	}
}

func TestOnlineDiagnosisAnyTLSFreshTCPRace(t *testing.T) {
	pin, port, accepted := diagnosisAnyTLSFixture(t)
	const host = "staged-entry.invalid"
	e := featureEngine(t, fmt.Sprintf("ipv6: false\nproxies: [{name: Staged, type: anytls, server: %s, port: %d, password: fixture-password, sni: example.com, fingerprint: '%s', tfo: true}]\nrules: ['MATCH,DIRECT']", host, port, pin))
	active := allProxies()["Staged"]
	addresses := []string{"127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5", "127.0.0.1", "::1"}
	var ips []netip.Addr
	for _, value := range addresses {
		ips = append(ips, netip.MustParseAddr(value))
	}
	for range 2 {
		live := &diagnosisRun{}
		fresh, closeProbe, err := newOnlineDiagnosisProxy(active, e.activeConfig, host, ips, live.record, nil)
		if err != nil {
			t.Fatal(err)
		}
		if fresh == active {
			t.Fatal("AnyTLS 诊断使用了活动实例")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		result := diagnoseProxy(ctx, fresh, "http://target.invalid/generate_204", diagnosisDNSOptions{
			Owner: e, Scope: e.dnsScope.Load(), Live: live, EntryIPs: ips,
			EntryDNS: &DiagnosisStep{ID: "entry_dns", Status: "ok", Addresses: addresses},
		})
		cancel()
		closeProbe()
		entry := result.Steps[1]
		want := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
		if result.Status != "success" || result.Steps[4].StatusCode != 204 || entry.ActualAddress != want {
			t.Fatalf("真实 AnyTLS 握手没有沿 DNS 候选胜出地址完成：%+v", result)
		}
		if len(entry.ConnectionAttempts) != 5 {
			t.Fatalf("应尝试五个 IPv4，IPv6 则按最终配置排除：%+v", entry.ConnectionAttempts)
		}
		for _, attempt := range entry.ConnectionAttempts {
			if attempt.Address == want && (attempt.Status != "selected" || !attempt.FirstResponse) {
				t.Fatalf("缺少首个实际响应或获选结果：%+v", attempt)
			}
		}
	}
	if accepted.Load() != 2 {
		t.Fatalf("两次诊断应各创建真实 AnyTLS 会话，实际 %d", accepted.Load())
	}
}

func TestRaceOnlineEntryTCPReportsFirstSocketAndDiscardsLosers(t *testing.T) {
	for _, mode := range []string{"在线", "离线"} {
		t.Run(mode, func(t *testing.T) { checkDiagnosisEntryRace(t, mode == "离线") })
	}
}

func checkDiagnosisEntryRace(t *testing.T, offline bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	const port = "443"
	first, second := netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("127.0.0.2")
	pending, failed := netip.MustParseAddr("127.0.0.3"), netip.MustParseAddr("127.0.0.4")
	ips := []netip.Addr{first, second, pending, failed}
	ctx, trace := startDiagnosisDialTrace(ctx, "staged-entry.invalid", port, nil, nil, ips...)
	firstResponse, secondResponse := make(chan struct{}), make(chan struct{})
	rejected := make(chan struct{})
	fast, fastPeer := net.Pipe()
	defer fastPeer.Close()
	late, latePeer := net.Pipe()
	defer latePeer.Close()
	var firstWait time.Duration
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		socket := httptrace.ContextClientTrace(ctx)
		socket.ConnectStart(network, address)
		endpoint := netip.MustParseAddrPort(address)
		var conn net.Conn
		var err error
		switch endpoint.Addr() {
		case first:
			// 最早完成真实连接的回调，但模拟调用者稍后才拿到 socket。
			// 同域名的一个候选已经拒绝；当前候选仍有独立的建连等待。
			<-rejected
			beforeWait := trace.now()
			time.Sleep(35 * time.Millisecond)
			firstWait = trace.now().Sub(beforeWait)
			socket.ConnectDone(network, address, nil)
			close(firstResponse)
			<-secondResponse
			return fixtureOnlineConn{Conn: fast, peer: net.TCPAddrFromAddrPort(endpoint)}, nil
		case second:
			<-firstResponse
			conn = fixtureOnlineConn{Conn: late, peer: net.TCPAddrFromAddrPort(endpoint)}
		case pending:
			<-ctx.Done()
			err = ctx.Err()
		case failed:
			err = errors.New("入口拒绝连接")
		}
		socket.ConnectDone(network, address, err)
		if endpoint.Addr() == failed {
			close(rejected)
		}
		if endpoint.Addr() == second {
			close(secondResponse)
		}
		return conn, err
	}
	var conn net.Conn
	var err error
	if offline {
		conn, err = dialPreviewAddresses(ctx, ips, port, dial, previewTCPDialOptions{raceAll: true})
	} else {
		conn, err = raceDiagnosisEntryTCP(ctx, ips, port, dial)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if want := netip.AddrPortFrom(first, 443).String(); conn.RemoteAddr().String() != want {
		t.Fatalf("期望真实首个 TCP 响应 %s，实际 %s", want, conn.RemoteAddr())
	}
	if err := latePeer.SetReadDeadline(time.Now().Add(time.Second)); err != nil && !errors.Is(err, io.ErrClosedPipe) {
		t.Fatal(err)
	}
	if _, err := latePeer.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("后完成的连接应立即关闭：%v", err)
	}
	want := map[string]string{
		"127.0.0.1:443": "selected", "127.0.0.2:443": "discarded",
		"127.0.0.3:443": "discarded", "127.0.0.4:443": "failed",
	}
	rows := trace.connectionAttempts(trace.confirmedPeer, true)
	if len(rows) != len(want) {
		t.Fatalf("所有候选地址都应启动拨号：%+v", rows)
	}
	for _, row := range rows {
		if row.Status != want[row.Address] || row.FirstResponse != (row.Status == "selected") {
			t.Fatalf("入口连接状态不正确：%+v", row)
		}
		if row.Address == pending.String()+":443" {
			if row.DelayMS != nil || row.DelayUS != nil || row.WaitUS == nil {
				t.Fatalf("被取消的尝试只能记录自己的等待：%+v", row)
			}
			continue
		}
		if row.DelayUS == nil || row.DelayMS == nil || *row.DelayUS/1000 != *row.DelayMS || row.WaitUS != nil {
			t.Fatalf("完成回调缺少本地址的耗时：%+v", row)
		}
		if row.Status == "selected" && (firstWait <= 0 || *row.DelayUS < firstWait.Microseconds()) {
			t.Fatalf("胜者计时 %d µs 小于在此连接回调内实际等待的 %v", *row.DelayUS, firstWait)
		}
	}
}

type fixtureOnlineConn struct {
	net.Conn
	peer net.Addr
}

func (c fixtureOnlineConn) RemoteAddr() net.Addr { return c.peer }
