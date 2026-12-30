package coreadapter

import (
	"context"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
)

// 同步管道阻塞第一条流的 FIN 写入，
// 模拟 HTTP transport 与调用方的 defer 并发关闭同一条流。
func TestAnyTLSConcurrentCloseAndRecycle(t *testing.T) {
	for _, scenario := range []string{"reuse", "write-error", "shutdown", "reuse-disabled"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var factory atomic.Pointer[padding.PaddingFactory]
				padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
				var peers []net.Conn
				client := session.NewClient(t.Context(), func(context.Context) (net.Conn, error) {
					conn, peer := net.Pipe()
					peers = append(peers, peer)
					return conn, nil
				}, &factory, "nodex-test", 0, 0, 0, scenario == "reuse-disabled")
				defer func() {
					for _, peer := range peers {
						peer.Close()
					}
					client.Close()
					// 空闲清理协程每 30 秒检查一次上下文。
					// 推进虚拟时钟后，清理协程才能收到停机信号并退出。
					time.Sleep(31 * time.Second)
					synctest.Wait()
				}()

				stream, err := client.CreateStream(t.Context())
				if err != nil {
					t.Fatal(err)
				}
				// 首次 SYN 缓存在会话内，未读取管道之前 FIN 无法写完。
				first := make(chan error, 1)
				go func() { first <- stream.Close() }()
				synctest.Wait()
				if len(first) != 0 {
					t.Fatal("没有阻塞在 FIN 写入阶段")
				}
				const followers = 8
				closed := make(chan struct{}, followers)
				for range followers {
					go func() {
						stream.Close()
						closed <- struct{}{}
					}()
				}
				synctest.Wait()
				if len(closed) != 0 {
					t.Fatal("会话仍在写 FIN，重复 Close 提前返回")
				}

				switch scenario {
				case "shutdown":
					// 内部关流持有会话锁，不可反过来等待正在发送 FIN 的协程。
					client.Close()
				case "write-error":
					peers[0].Close()
				default:
					go io.Copy(io.Discard, peers[0])
				}
				for range followers {
					<-closed
				}
				closeErr := <-first
				if (scenario == "reuse" || scenario == "reuse-disabled") && closeErr != nil {
					t.Fatal(closeErr)
				}
				next, err := client.CreateStream(t.Context())
				if scenario == "shutdown" {
					if err == nil || len(peers) != 1 {
						t.Fatal("已关闭的客户端仍允许新流")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				want := 2
				if scenario == "reuse" {
					want = 1
				}
				if len(peers) != want {
					t.Fatalf("建立了 %d 条底层连接，期望 %d 条", len(peers), want)
				}
				if want == 2 {
					go io.Copy(io.Discard, peers[1])
				}
				if err := next.Close(); err != nil {
					t.Fatal(err)
				}
			})
		})
	}
}
