package coreadapter

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
)

// 真实 AnyTLS 流配合内存双工连接。对端只消费帧，读操作必须由本地关闭解除。
// 同步启动读、写和关闭协程，检测关闭原因的并发读写。
func TestAnyTLSStreamConcurrentReadWriteAndClose(t *testing.T) {
	var factory atomic.Pointer[padding.PaddingFactory]
	padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
	for i := range 100 {
		local, remote := net.Pipe()
		go func() {
			defer remote.Close()
			_, _ = io.Copy(io.Discard, remote)
		}()
		c := session.NewClientSession(local, &factory, "nodex-test")
		c.Run()
		stream, err := c.OpenStream()
		if err != nil {
			_ = c.Close()
			t.Fatal(err)
		}
		closeConn, want := stream.Close, io.ErrClosedPipe
		if i%2 == 1 {
			closeConn, want = c.Close, net.ErrClosed
		}
		start := make(chan struct{})
		var workers sync.WaitGroup
		workers.Go(func() {
			<-start
			if _, err := stream.Read(make([]byte, 8)); !errors.Is(err, want) {
				t.Errorf("读操作没有返回正确的关流原因 %v，期望 %v", err, want)
			}
		})
		workers.Go(func() {
			<-start
			// 关闭前的在途写可以成功，关闭后的写必须稳定返回首次关闭原因。
			_, _ = stream.Write([]byte("before-close"))
		})
		close(start)
		_ = closeConn()
		workers.Wait()
		if _, err := stream.Write([]byte("after-close")); !errors.Is(err, want) {
			t.Errorf("写操作没有返回正确的关流原因 %v，期望 %v", err, want)
		}
		if err := stream.Close(); !errors.Is(err, want) {
			t.Errorf("重复关闭改变了关流原因 %v，期望 %v", err, want)
		}
		_ = c.Close()
	}
}

// 回收钩子必须在发布流之前设置，且关闭后只能执行一次。顺序创建多个流应复用连接。
func TestAnyTLSStreamCloseKeepsIdleSessionReusable(t *testing.T) {
	var factory atomic.Pointer[padding.PaddingFactory]
	padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &factory)
	var dials atomic.Int32
	client := session.NewClient(t.Context(), func(context.Context) (net.Conn, error) {
		dials.Add(1)
		local, remote := net.Pipe()
		go func() {
			defer remote.Close()
			_, _ = io.Copy(io.Discard, remote)
		}()
		return local, nil
	}, &factory, "nodex-test", time.Minute, time.Minute, 0, false)
	defer client.Close()
	for range 100 {
		stream, err := client.CreateStream(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := stream.Write([]byte("test")); err != nil {
			t.Fatal(err)
		}
		if err := stream.Close(); err != nil {
			t.Fatal(err)
		}
		if err := stream.Close(); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("重复关闭应返回已关闭 %v", err)
		}
	}
	if dials.Load() != 1 {
		t.Fatalf("顺序流应复用会话，实际建连 %d 次", dials.Load())
	}
}
