package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/http/httptrace"
	"net/netip"
	"strconv"
	"testing"
	"testing/synctest"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
)

func TestMihomoTCPConcurrentRacesProxyEntryIPs(t *testing.T) {
	const host = "parallel-node-entry.invalid"
	dns, queries := revisionDNS(t, []string{"127.0.0.2", "127.0.0.1"}, nil, 0)
	upstream, accepted := startSocksUpstream(t)
	target := startEcho(t)
	config := fmt.Sprintf("ipv6: false\ntcp-concurrent: true\ndns: {enable: true, ipv6: false, proxy-server-nameserver: ['%s']}\nproxies: [{name: Parallel, type: socks5, server: %s, port: %d}]\nrules: ['MATCH,DIRECT']\n", dns, host, upstream.Port)
	featureEngine(t, config)
	if !dialer.GetTcpConcurrent() {
		t.Fatal("最终配置没有开启 Mihomo TCP 并发")
	}
	proxy := allProxies()["Parallel"]
	if proxy == nil {
		t.Fatal("未加载测试节点")
	}
	metadata, err := metadataForURL("http://" + target.String())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	winner := upstream.String()
	other := net.JoinHostPort("127.0.0.2", strconv.Itoa(upstream.Port))
	started, finished := make(chan string, 2), make(chan string, 2)
	allowWinner, allowOther := make(chan struct{}), make(chan struct{})
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		ConnectStart: func(_, address string) {
			var gate <-chan struct{}
			switch address {
			case winner:
				gate = allowWinner
			case other:
				gate = allowOther
			default:
				return
			}
			// 两个真实拨号都必须进入 socket 创建路径后才放行获胜地址。
			// 串行拨号无法同时到达两个回调，慢地址也不会靠运气先建立连接。
			started <- address
			select {
			case <-gate:
			case <-ctx.Done():
			}
		},
		ConnectDone: func(_, address string, _ error) {
			if address == winner || address == other {
				finished <- address
			}
		},
	})
	type outcome struct {
		peer string
		err  error
	}
	result := make(chan outcome, 1)
	go func() {
		conn, err := proxy.DialContext(ctx, metadata)
		if err != nil {
			result <- outcome{err: err}
			return
		}
		defer conn.Close()
		result <- outcome{peer: conn.RemoteAddr().String()}
	}()
	waitForBoth := func(events <-chan string) {
		t.Helper()
		seen := make(map[string]bool, 2)
		for range 2 {
			select {
			case addr := <-events:
				seen[addr] = true
			case <-ctx.Done():
				t.Fatalf("没有观测到两个入口的 TCP 尝试：%v", seen)
			}
		}
		if !seen[winner] || !seen[other] {
			t.Fatalf("尝试了错误的入口：%v", seen)
		}
	}
	waitForBoth(started)
	close(allowWinner)
	select {
	case got := <-result:
		if got.err != nil || got.peer != winner || queries.Load() == 0 || accepted.Load() != 1 {
			t.Fatalf("Mihomo 未使用首个 TCP 成功的 SOCKS5 对端 %s：%+v", winner, got)
		}
	case <-ctx.Done():
		t.Fatal("可用入口没有在仍等待另一候选时胜出")
	}
	close(allowOther)
	waitForBoth(finished)
}

func TestOfflineTCPConcurrentStartsBothCandidatesBeforeFallbackDelay(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		addresses := []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("127.0.0.2")}
		started := make(chan string, 2)
		releaseWinner := make(chan struct{})
		winner, peer := net.Pipe()
		defer peer.Close()
		const winnerAddr = "127.0.0.2:443"
		start := time.Now()
		type outcome struct {
			conn net.Conn
			err  error
		}
		finished := make(chan outcome, 1)
		go func() {
			conn, err := dialPreviewAddresses(ctx, addresses, "443", func(ctx context.Context, _, address string) (net.Conn, error) {
				started <- address
				if address == winnerAddr {
					<-releaseWinner
					return winner, nil
				}
				<-ctx.Done()
				return nil, ctx.Err()
			}, previewTCPDialOptions{concurrent: true})
			finished <- outcome{conn, err}
		}()
		first, second := <-started, <-started
		close(releaseWinner)
		result := <-finished
		if result.conn != nil {
			defer result.conn.Close()
		}
		if first == second || time.Since(start) != 0 || result.err != nil || result.conn != winner {
			t.Fatalf("两个候选应在同一时刻启动并采用首个成功连接：%s %s，耗时 %s，错误 %v", first, second, time.Since(start), result.err)
		}
	})
}

func TestOfflineTCPConcurrentKeepsExplicitAddressFamilyPreference(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		ips := []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("::1")}
		preferred, v6Peer := net.Pipe()
		fallback, v4Peer := net.Pipe()
		defer v6Peer.Close()
		defer v4Peer.Close()
		finished := make(chan net.Conn, 1)
		go func() {
			conn, _ := dialPreviewAddresses(ctx, ips, "443", func(_ context.Context, _, address string) (net.Conn, error) {
				if address == "[::1]:443" {
					time.Sleep(100 * time.Millisecond)
					return preferred, nil
				}
				return fallback, nil
			}, previewTCPDialOptions{preferredFamily: 6, concurrent: true})
			finished <- conn
		}()
		winner := <-finished
		if winner != nil {
			defer winner.Close()
		}
		if winner != preferred {
			t.Fatal("备用地址先连通时应在优先窗口内等待首选 IPv6")
		}
	})
}
