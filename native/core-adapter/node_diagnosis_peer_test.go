package coreadapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
	"github.com/metacubex/mihomo/tunnel/statistic"
	M "github.com/metacubex/sing/common/metadata"
	D "github.com/miekg/dns"
)

// 使用固定内核的真实 AnyTLS 会话服务端，所有 TLS、鉴权和 HTTP 只在回环内。
func diagnosisAnyTLSFixture(t *testing.T) (string, int, *atomic.Int32) {
	return diagnosisAnyTLSFixtureWithTarget(t, previewServeHEAD)
}

func diagnosisAnyTLSFixtureWithTarget(t *testing.T, serveTarget func(net.Conn)) (string, int, *atomic.Int32) {
	t.Helper()
	seed := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	certificate := seed.TLS.Certificates[0]
	seed.Close()
	pin := sha256.Sum256(certificate.Certificate[0])
	listener, err := tls.Listen("tcp4", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	accepted := &atomic.Int32{}
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			go func() {
				defer connection.Close()
				_ = connection.SetDeadline(time.Now().Add(5 * time.Second))
				header := make([]byte, 34)
				if _, err := io.ReadFull(connection, header); err != nil {
					return
				}
				auth := sha256.Sum256([]byte("fixture-password"))
				if !bytes.Equal(header[:32], auth[:]) {
					return
				}
				if _, err := io.CopyN(io.Discard, connection, int64(binary.BigEndian.Uint16(header[32:]))); err != nil {
					return
				}
				var factory atomic.Pointer[padding.PaddingFactory]
				padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
				server := session.NewServerSession(connection, func(stream *session.Stream) {
					defer stream.Close()
					if destination, err := M.SocksaddrSerializer.ReadAddrPort(stream); err != nil || destination.Fqdn != "target.invalid" {
						return
					}
					if stream.HandshakeSuccess() != nil {
						return
					}
					serveTarget(stream)
				}, &factory)
				server.Run()
				_ = server.Close()
			}()
		}
	}()
	return hex.EncodeToString(pin[:]), listener.Addr().(*net.TCPAddr).Port, accepted
}

func TestDiagnosisPeerSurvivesAnyTLSSessionReuseWithoutNewDNS(t *testing.T) {
	pin, port, accepted := diagnosisAnyTLSFixture(t)
	dns, dnsCalls := revisionDNS(t, []string{"192.0.2.19"}, nil, 0)
	e := featureEngine(t, fmt.Sprintf("hosts: {reused-entry.invalid: 127.0.0.1}\ndns: {enable: true, nameserver: ['%s'], proxy-server-nameserver: ['%s']}\nproxies: [{name: Reused, type: anytls, server: reused-entry.invalid, port: %d, password: fixture-password, sni: example.com, fingerprint: '%s'}]\nrules: ['MATCH,DIRECT']", dns, dns, port, pin))
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	proxy := allProxies()["Reused"]
	history, selections, generation := proxy.DelayHistory(), currentSelections(), e.generation
	up, down := statistic.DefaultManager.Total()
	for attempt := 0; attempt < 2; attempt++ {
		result := runEntryDiagnosis(t, e, "Reused", "http://target.invalid/generate_204")
		if result.Status != "success" || result.Steps[4].StatusCode != 204 || result.Steps[0].Status != "not_observable" || len(result.Steps[0].Addresses) != 0 || len(result.Steps[0].Upstreams) != 0 {
			t.Fatalf("复用/hosts连接被补造DNS证据：%+v", result)
		}
		want := net.JoinHostPort("127.0.0.1", fmt.Sprint(port))
		if result.Steps[1].ObservedAddress != want || result.Steps[1].ActualAddress != "" {
			t.Fatalf("无新DNS时丢失实际会话对端或伪造DNS匹配：%+v", result.Steps[1])
		}
	}
	// 活动实例的第三次请求复用原会话，无独立的 TLS 握手。
	run := &diagnosisRun{}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	reused := diagnoseProxy(ctx, proxy, "http://target.invalid/generate_204", diagnosisDNSOptions{Owner: e, Config: e.activeConfig, Live: run})
	run.complete(reused, nil)
	if reused.Status != "success" || !slices.ContainsFunc(run.value.Steps, func(step DiagnosisStep) bool {
		return step.ID == "node_tls" && step.Status == "proven_by_request" && step.HandshakeAddress == nil
	}) {
		t.Fatalf("复用会话不可上报本次握手对端：%+v", run.value.Steps)
	}
	if accepted.Load() != 1 || dnsCalls.Load() != 0 {
		t.Fatalf("未复用同一AnyTLS会话或额外解析：sessions=%d dns=%d", accepted.Load(), dnsCalls.Load())
	}
	afterUp, afterDown := statistic.DefaultManager.Total()
	if e.generation != generation || !reflect.DeepEqual(history, proxy.DelayHistory()) || !reflect.DeepEqual(selections, currentSelections()) || up != afterUp || down != afterDown {
		t.Fatal("诊断改变了配置、健康、选择或业务统计")
	}
	assertEcho(t, connection, "after-reused-peer-observation")
}

// 测试包装器注入观测事件和对端地址，实际请求通过回环 SOCKS 服务转发。
// DNS 候选和连接对端分别取自两类独立事件。
type diagnosisPeerProxy struct {
	C.Proxy
	beforeDial func()
	peer       net.Addr
}

func (p diagnosisPeerProxy) DialContext(ctx context.Context, metadata *C.Metadata) (C.Conn, error) {
	if p.beforeDial != nil {
		p.beforeDial()
	}
	conn, err := p.Proxy.DialContext(ctx, metadata)
	if err != nil || p.peer == nil {
		return conn, err
	}
	return diagnosisPeerConn{Conn: conn, peer: p.peer}, nil
}

type diagnosisPeerConn struct {
	C.Conn
	peer net.Addr
}

func (c diagnosisPeerConn) RemoteAddr() net.Addr { return c.peer }

func TestDiagnosisPeerAndConcurrentDNSCandidatesRemainIndependent(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	e := featureEngine(t, fmt.Sprintf("hosts: {observed-entry.invalid: 127.0.0.1}\nproxies: [{name: Observed, type: socks5, server: observed-entry.invalid, port: %d}]\nrules: ['MATCH,DIRECT']", upstream.Port))
	for _, reservedPeer := range []bool{false, true} {
		t.Run(fmt.Sprintf("reserved-peer=%v", reservedPeer), func(t *testing.T) {
			query := new(D.Msg)
			query.SetQuestion("observed-entry.invalid.", D.TypeA)
			message := new(D.Msg)
			message.SetReply(query)
			candidate := "198.18.2.66"
			if reservedPeer {
				candidate = "192.0.2.10"
			}
			message.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 60}, A: net.ParseIP(candidate)}}
			wrapped := diagnosisPeerProxy{Proxy: allProxies()["Observed"], beforeDial: func() {
				collectDiagnosisDNS(dnsObservation{Question: query.Question[0], Msg: message, Initiator: dnsInitiatorProxy, Upstream: "udp://127.0.0.1:5353", Start: time.Now()})
			}}
			wantPeer := upstream.String()
			if reservedPeer {
				wrapped.peer = &net.TCPAddr{IP: net.ParseIP("198.18.2.66"), Port: 1443}

			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			result := diagnoseProxy(ctx, wrapped, target.URL, diagnosisDNSOptions{Config: e.activeConfig, Owner: e})
			if result.Status != "success" || result.Steps[1].ActualAddress != "" {
				t.Fatal(result)
			}
			dns, connect := result.Steps[0], result.Steps[1]
			if reservedPeer {
				if len(dns.Addresses) != 1 || dns.Addresses[0] != candidate || dns.EntryAddressUnavailable || connect.ObservedAddress != "" || !connect.EntryAddressUnavailable {
					t.Fatal(result)
				}
			} else if len(dns.Addresses) != 0 || !dns.EntryAddressUnavailable || connect.ObservedAddress != wantPeer || connect.EntryAddressUnavailable {
				t.Fatal(result)
			}
		})
	}
}
