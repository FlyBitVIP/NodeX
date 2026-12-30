package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/proxydialer"
	C "github.com/metacubex/mihomo/constant"
	"go.yaml.in/yaml/v3"
)

// 只展开能确定当前成员的策略组。负载均衡组在拨号时按目标选择成员，
// 下游节点的域名由前置代理解析。
func diagnosticPath(exit C.Proxy, proxies map[string]C.Proxy) ([]C.Proxy, error) {
	var reverse []C.Proxy
	seen := make(map[C.Proxy]bool)
	for p := exit; p != nil; {
		if seen[p] {
			return nil, failure("INVALID_CONFIG", "链式代理的拨号路径存在循环", false)
		}
		seen[p] = true
		if isGroup(p.Type()) {
			g, ok := p.Adapter().(interface{ Now() string })
			if !ok || p.Type() == C.LoadBalance || p.Type() == C.Relay {
				reverse = append(reverse, p)
				break
			}
			next := groupMember(p, g.Now())
			if next == nil {
				return nil, failure("NODE_NOT_FOUND", "链式代理的前置策略组没有可用成员", true)
			}
			p = next
			continue
		}
		reverse = append(reverse, p)
		dialer := p.ProxyInfo().DialerProxy
		if dialer == "" {
			break
		}
		p = proxies[dialer]
		if p == nil {
			return nil, failure("NODE_NOT_FOUND", "链式代理的前置节点已不可用", true)
		}
	}
	slices.Reverse(reverse)
	return reverse, nil
}

func diagnosticPathType(path []C.Proxy) string {
	types := make([]string, 0, len(path))
	for _, p := range path {
		types = append(types, p.Type().String())
	}
	return strings.Join(types, " -> ")
}

// 仅重建与运行节点一致的静态配置。动态 provider 可能有覆盖项，只能使用已生效的原链。
func diagnosticMappings(config []byte, path []C.Proxy) []map[string]any {
	var raw struct {
		Proxies []map[string]any `yaml:"proxies"`
	}
	if yaml.Unmarshal(config, &raw) != nil {
		return nil
	}
	byName := make(map[string]map[string]any)
	for _, row := range raw.Proxies {
		if m, err := canonicalPreviewMapping(row); err == nil {
			if name, ok := m["name"].(string); ok {
				byName[name] = m
			}
		}
	}
	var via []map[string]any
	for _, p := range path[1:] {
		m := byName[p.Name()]
		if p.ProxyInfo().ProviderName != "" || m == nil || m["dialer-proxy"] != p.ProxyInfo().DialerProxy {
			return nil
		}
		via = append(via, m)
	}
	return via
}

// 每一跳只能由上一跳拨出。单独观察下游 TLS、鉴权和 CONNECT 响应，
// 不把出口的协商结果合并到物理入口，也不记录配置中的账户、密码或订阅链接。
func openDiagnosisChain(entry C.Proxy, via []map[string]any, expected []C.Proxy, live *diagnosisRun) (*diagnosticChain, func(), error) {
	opened := []C.Proxy{&diagnosisChainHop{Proxy: entry, index: 1, live: live}}
	closeHops := func() {
		for i := len(opened) - 1; i > 0; i-- {
			_ = opened[i].Close()
		}
	}
	for i, m := range via {
		previous := opened[i]
		kind, _ := m["type"].(string)
		prefix := fmt.Sprintf("第 %d 跳 %s", i+2, kind)
		emit := func(step DiagnosisStep) {
			if live.hasStatus("chain", "error") {
				return
			}
			status := "running"
			if step.Status == "error" {
				status = "error"
			}
			live.note("chain", status, prefix+" · "+step.Message, step.DelayMS)
		}
		wire, finish := wrapDiagnosisDialer(m, proxydialer.New(previous, false), emit)
		p, err := adapter.ParseProxy(m, adapter.WithDialerForAPI(wire))
		if err != nil {
			closeHops()
			return nil, nil, failure("INVALID_CONFIG", prefix+"无法建立独立诊断实例", false)
		}
		opened = append(opened, &diagnosisChainHop{Proxy: &tlsDiagnosticProxy{Proxy: p, finish: finish}, index: i + 2, live: live})
		if expected != nil {
			original := expected[i+1]
			if p.Name() != original.Name() || p.Addr() != original.Addr() || p.Type() != original.Type() {
				closeHops()
				return nil, nil, failure("STALE_OPERATION", prefix+"与运行中的节点配置不一致，请刷新后重试", true)
			}
		}
	}
	return &diagnosticChain{Proxy: entry, hops: opened, live: live}, closeHops, nil
}

// 拨号从出口向入口逐层调用，错误也会逐层返回。只保留最先失败的一跳，
// 不让外围的 EOF 或超时覆盖已观察到的拒绝原因。
type diagnosisChainHop struct {
	C.Proxy
	index int
	live  *diagnosisRun
}

func (p *diagnosisChainHop) DialContext(ctx context.Context, metadata *C.Metadata) (C.Conn, error) {
	start := time.Now()
	conn, err := p.Proxy.DialContext(ctx, metadata)
	ms := time.Since(start).Milliseconds()
	if err == nil {
		if rejection := p.live.protocolRejection(); rejection != "" {
			_ = conn.Close()
			conn, err = nil, errors.New(rejection)
		}
	}
	if !p.live.hasStatus("chain", "error") {
		label := fmt.Sprintf("第 %d 跳 %s", p.index, p.Type().String())
		if err != nil {
			p.live.note("chain", "error", label+" 拨号失败："+redactLog(err.Error()), &ms)
		} else {
			p.live.note("chain", "running", label+" 已返回协议流", &ms)
		}
	}
	return conn, err
}

// 物理连接、DNS、证书只读取入口的元数据。业务请求始终交给最后一跳。
type diagnosticChain struct {
	C.Proxy
	hops []C.Proxy
	live *diagnosisRun
}

func (c *diagnosticChain) diagnosisQUICPeer(connected bool) string {
	return observedQUICHandshakePeer(c.Proxy, connected)
}

func (c *diagnosticChain) DialContext(ctx context.Context, metadata *C.Metadata) (C.Conn, error) {
	for i, hop := range c.hops {
		c.live.note("chain", "running", fmt.Sprintf("第 %d 跳 %s · %s", i+1, hop.Type().String(), handshakeText(hop.Addr())), nil)
	}
	start := time.Now()
	conn, err := c.hops[len(c.hops)-1].DialContext(ctx, metadata)
	ms := time.Since(start).Milliseconds()
	if !c.live.hasStatus("chain", "error") {
		if err != nil {
			c.live.note("chain", "error", "链式拨号失败："+redactLog(err.Error()), &ms)
		} else {
			c.live.note("chain", "ok", "已取得出口协议流，正在验证端到端请求", &ms)
		}
	}
	return conn, err
}
