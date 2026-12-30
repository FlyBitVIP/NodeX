package coreadapter

import (
	"context"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/transport/socks5"
	"github.com/metacubex/mihomo/tunnel/statistic"
	"golang.org/x/net/proxy"
)

func localSOCKSDialer(t *testing.T, port int) proxy.ContextDialer {
	t.Helper()
	dialer, err := proxy.SOCKS5("tcp", fmt.Sprintf("127.0.0.1:%d", port), nil, &net.Dialer{})
	if err != nil {
		t.Fatal(err)
	}
	return dialer.(proxy.ContextDialer)
}

// 上游只接收连接，在内核停机（或以相同模式重启）后才允许完成握手。
// 复现已发起拨号、尚未加入统计表的窗口，不靠固定延时猜测握手时机。
func TestPendingTCPDoesNotOutliveStop(t *testing.T) {
	for _, restart := range []bool{false, true} {
		t.Run(fmt.Sprintf("restart=%t", restart), func(t *testing.T) {
			ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			e := featureEngine(t, fmt.Sprintf("proxies: [{name: Out, type: socks5, server: 127.0.0.1, port: %d}]\nrules: ['MATCH,Out']\n", ln.Addr().(*net.TCPAddr).Port))
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			conn, err := localSOCKSDialer(t, e.port).DialContext(ctx, "tcp", "127.0.0.1:7777")
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			_ = ln.SetDeadline(time.Now().Add(3 * time.Second))
			late, err := ln.AcceptTCP()
			if err != nil {
				t.Fatal(err)
			}
			defer late.Close()
			if _, err := e.invoke("core.stop", "{}"); err != nil {
				t.Fatal(err)
			}
			if restart {
				r := featureCall(t, e, "core.start", StartOptions{Config: "rules: ['MATCH,REJECT']\n", Revision: "new", ProfileID: "next"})
				if !r.OK {
					t.Fatal(r.Error)
				}
			}
			_ = late.SetDeadline(time.Now().Add(2 * time.Second))
			if _, _, _, err := socks5.ServerHandshake(late, nil); err == nil {
				// 即使拨号器在握手返回后才检测到取消，已取消的连接也不应传输业务数据。
				go func() { _, _ = io.Copy(late, late) }()
			}
			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			_, _ = conn.Write([]byte("hello"))
			var reply [5]byte
			n, err := conn.Read(reply[:])
			if n != 0 || err == nil || isPendingTimeout(err) {
				t.Fatalf("停机后旧请求未被关闭，读到 %q，错误 %v", reply[:n], err)
			}
			statistic.DefaultManager.Range(func(statistic.Tracker) bool {
				t.Error("停机后旧拨号被登记为活动连接")
				return false
			})
		})
	}
}

func isPendingTimeout(err error) bool {
	e, ok := err.(net.Error)
	return ok && e.Timeout()
}

// 使用本地 hosts、SOCKS、真实 TCP 回显同时驱动入站鉴权、域名解析及路由。
// 切换期间允许短暂停收；稳定后还必须能收到回显，避免把所有连接都失败当作通过。
func TestHotProfileSwitchDuringTCPDial(t *testing.T) {
	cfg := func(i int) string {
		return fmt.Sprintf("ipv6: false\nhosts: {echo.test: 127.0.0.1}\nrules: ['DST-PORT,%d,REJECT', 'MATCH,DIRECT']\n", 101+i)
	}
	target := fmt.Sprintf("echo.test:%d", startEcho(t).Port)
	e := featureEngine(t, cfg(0))
	dialer := localSOCKSDialer(t, e.port)
	probe := func() bool {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		conn, err := dialer.DialContext(ctx, "tcp", target)
		if err != nil {
			return false
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(time.Second))
		if _, err := conn.Write([]byte("x")); err != nil {
			return false
		}
		var data [1]byte
		_, err = io.ReadFull(conn, data[:])
		return err == nil && data[0] == 'x'
	}
	if !probe() {
		t.Fatal("初始本地回显失败")
	}
	var wg sync.WaitGroup
	var success, attempts atomic.Int64
	done := make(chan struct{})
	var started sync.WaitGroup
	for range 4 {
		started.Add(1)
		wg.Go(func() {
			started.Done()
			for {
				select {
				case <-done:
					return
				default:
				}
				attempts.Add(1)
				if probe() {
					success.Add(1)
				}
			}
		})
	}
	defer func() { close(done); wg.Wait() }()
	started.Wait()
	for i := 1; i <= 10; i++ {
		r := featureCall(t, e, "core.start", StartOptions{Config: cfg(i), Revision: fmt.Sprintf("new%d", i), ProfileID: fmt.Sprintf("profile%d", i), RefreshRevision: e.revision, HotReloadOnly: true, SwitchProfile: true})
		if !r.OK {
			t.Fatal(r.Error)
		}
	}
	if !probe() || success.Load() == 0 {
		t.Fatal("热切换后本地回显失败或并发连接未成功")
	}
	t.Logf("切换期间本地回显成功 %d 次，发起 %d 次", success.Load(), attempts.Load())
}
