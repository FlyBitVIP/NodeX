package adapter

import (
	"context"
	"io"
	"net"
	"sync"
	"sync/atomic"

	"github.com/metacubex/mihomo/common/callback"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// 每个可选策略组实例各自记录通过它建立的流。即使多个组共用一个节点，
// 或两份订阅有同名组，手动切换也只会结束该实例下走旧成员的流。
type nodexGroupConnections struct {
	name     string
	revision atomic.Uint64
	mu       sync.Mutex
	selected string
	live     map[*nodexGroupFlow]struct{}
}

type nodexGroupFlow struct {
	io.Closer
	member   string
	released <-chan struct{}
}

func newNodexGroupConnections(proxy C.ProxyAdapter) *nodexGroupConnections {
	switch proxy.Type() {
	case C.Selector, C.Fallback, C.URLTest:
		return &nodexGroupConnections{name: proxy.Name(), live: make(map[*nodexGroupFlow]struct{})}
	default:
		return nil
	}
}

func (g *nodexGroupConnections) dialTCP(ctx context.Context, metadata *C.Metadata, proxy C.ProxyAdapter) (C.Conn, error) {
	revision := g.revision.Load()
	conn, err := proxy.DialContext(ctx, metadata)
	if err != nil {
		return nil, err
	}
	return trackNodexGroupFlow(g, revision, conn, nil, callback.NewCloseCallbackConn)
}

func (g *nodexGroupConnections) dialUDP(ctx context.Context, metadata *C.Metadata, proxy C.ProxyAdapter) (C.PacketConn, error) {
	revision := g.revision.Load()
	conn, err := proxy.ListenPacketContext(ctx, metadata)
	if err != nil {
		return nil, err
	}
	return trackNodexGroupFlow(g, revision, conn, statistic.NodexUDPRelease(ctx), callback.NewCloseCallbackPacketConn)
}

func trackNodexGroupFlow[T interface {
	C.Connection
	io.Closer
}](g *nodexGroupConnections, revision uint64, conn T, released <-chan struct{}, wrap func(T, func()) T) (T, error) {
	// Mihomo 从出口向外追加链路，此刻外层父组还没有追加。倒数第二项
	// 是本组实际拨出的直接成员，包括子组、自定义名称和内置出口。
	chain := conn.Chains()
	if len(chain) < 2 || chain[len(chain)-1] != g.name {
		return conn, nil
	}
	flow := &nodexGroupFlow{Closer: conn, member: chain[len(chain)-2], released: released}
	g.mu.Lock()
	if revision != g.revision.Load() && flow.member != g.selected {
		// 切换期间才完成的旧拨号同样不能交给业务。后续拨号重新选路。
		g.mu.Unlock()
		_ = conn.Close()
		var zero T
		return zero, net.ErrClosed
	}
	g.live[flow] = struct{}{}
	g.mu.Unlock()
	return wrap(conn, func() {
		g.mu.Lock()
		delete(g.live, flow)
		g.mu.Unlock()
	}), nil
}

// NodexBeginRetireGroupConnections 在选择提交时立即标记并摘下旧流，保证迟到拨号
// 仍能看到新代次。调用方释放控制锁后再执行返回的关闭操作，等待 UDP 清理后才回执。
func (g *nodexGroupConnections) NodexBeginRetireGroupConnections(selected string) func() {
	g.mu.Lock()
	g.selected = selected
	g.revision.Add(1)
	var retired []*nodexGroupFlow
	for flow := range g.live {
		if flow.member != selected {
			delete(g.live, flow)
			retired = append(retired, flow)
		}
	}
	g.mu.Unlock()
	if len(retired) == 0 {
		return nil
	}
	return func() { retireGroupFlows(retired) }
}

func retireGroupFlows(retired []*nodexGroupFlow) {
	var pending []<-chan struct{}
	for _, flow := range retired {
		_ = flow.Close()
		if flow.released != nil {
			pending = append(pending, flow.released)
		}
	}
	statistic.NodexWaitForUDPRelease(pending)
}
