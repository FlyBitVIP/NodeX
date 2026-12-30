package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"
)

// 用真实 TLS 和 AnyTLS 服务器同时占满 32 条连接，然后连续复用。每条流发送
// 独立的校验字节，除连接数外也检查回包归属、请求数和正常路径上的额外心跳。
func TestAnyTLSReuseConcurrentTraffic(t *testing.T) {
	const workers, rounds = 32, 100
	p := newAnyTLSFaultPeer(t)
	var ready, done sync.WaitGroup
	ready.Add(workers)
	for worker := range workers {
		done.Go(func() {
			for round := range rounds {
				ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
				metadata, err := metadataForURL("https://echo.invalid")
				var c net.Conn
				if err == nil {
					c, err = p.proxy.DialContext(ctx, metadata)
				}
				cancel() // 调用者在拨号完成后立刻释放上下文，不应导致迟发的取消。
				if round == 0 {
					ready.Done()
					ready.Wait()
				}
				if err != nil {
					t.Errorf("流 %d/%d 建连失败: %v", worker, round, err)
					return
				}
				_ = c.SetDeadline(time.Now().Add(8 * time.Second))
				want := byte(worker + round*workers)
				var got [1]byte
				if _, err = c.Write([]byte{want}); err == nil {
					_, err = io.ReadFull(c, got[:])
				}
				_ = c.Close()
				if err != nil || got[0] != want {
					t.Errorf("流 %d/%d 回包 %d，应为 %d: %v", worker, round, got[0], want, err)
					return
				}
			}
		})
	}
	done.Wait()
	if p.physical.Load() != workers || p.requests.Load() != workers*rounds || p.heartbeats.Load() != 0 {
		t.Fatalf("TLS 连接 %d，业务请求 %d，额外心跳 %d", p.physical.Load(), p.requests.Load(), p.heartbeats.Load())
	}
}

type exhaustedAnyTLSAttempt struct{ error }

func (e exhaustedAnyTLSAttempt) Unwrap() error            { return e.error }
func (exhaustedAnyTLSAttempt) NodexAnyTLSRetryExhausted() {}

// 多 IP 入口子轮超时会将 context.Canceled 转成 DeadlineExceeded。
// 禁止重试标记必须穿过这层错误转换，只有普通拨号可切换至第二个 IP。
func TestAnyTLSRecoveryEntryBudget(t *testing.T) {
	for _, recovery := range []bool{false, true} {
		attempts := 0
		ips := []netip.Addr{netip.MustParseAddr("192.0.2.1"), netip.MustParseAddr("192.0.2.2")}
		got, err := establishNodeStream(t.Context(), "entry.invalid", func(ctx context.Context) (netip.Addr, error) {
			attempts++
			round := ctx.Value(nodeRetryKey{}).(*nodeDialRound)
			all := round.candidates(ctx, "entry.invalid", nil, ips)
			if len(all) == 0 {
				return netip.Addr{}, io.EOF
			}
			round.connected, round.wireAttempted = all[0], true
			if attempts == 1 {
				round.cancel()
				if recovery {
					return netip.Addr{}, fmt.Errorf("dial: %w", exhaustedAnyTLSAttempt{ctx.Err()})
				}
				return netip.Addr{}, ctx.Err()
			}
			return all[0], nil
		})
		if recovery {
			var marker interface{ NodexAnyTLSRetryExhausted() }
			if attempts != 1 || !errors.As(err, &marker) {
				t.Fatalf("补拨后错误触发额外入口轮试，尝试 %d 次: %v", attempts, err)
			}
		} else if err != nil || attempts != 2 || got != ips[1] {
			t.Fatalf("正常备用入口失效，尝试 %d 次，地址 %v: %v", attempts, got, err)
		}
	}
}
