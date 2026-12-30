package coreadapter

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"sync"
	"sync/atomic"

	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

// 官方 ApplyConfig 仅记录 provider 初始化错误；保留结果供宿主确认是否启动成功。
// 同一 Initial 只能运行一次，重复 Initial 会关闭该 provider 的已建立连接。
type readyProxyProvider struct {
	P.ProxyProvider
	beforeInit func()
	once       sync.Once
	err        error
}

// 官方内核分别发布静态节点和 provider。适配层只在配置成功时发布完整视图，
// provider 在后台热更新时通过 Version 作废索引，测速和界面查询共享不可变快照。
type proxyIndex struct {
	mu         sync.Mutex
	static     map[string]C.Proxy
	providers  map[string]P.ProxyProvider
	versions   map[string]uint32
	membership *proxyMembership
}

// 每次 provider 换代都发布新的不可变成员表，供快照用对象身份识别同名节点热更。
type proxyMembership struct {
	members map[string]C.Proxy
}

var activeProxyIndex atomic.Pointer[proxyIndex]

func publishProxyIndex(static map[string]C.Proxy, providers map[string]P.ProxyProvider) {
	activeProxyIndex.Store(&proxyIndex{static: static, providers: providers})
}

func allProxies() map[string]C.Proxy {
	return currentProxyMembership().members
}

func currentProxyMembership() *proxyMembership {
	index := activeProxyIndex.Load()
	if index == nil {
		return &proxyMembership{}
	}
	index.mu.Lock()
	defer index.mu.Unlock()
	stale := index.membership == nil
	for name, provider := range index.providers {
		if index.versions[name] != provider.Version() {
			stale = true
			break
		}
	}
	if stale {
		members := maps.Clone(index.static)
		versions := make(map[string]uint32, len(index.providers))
		for name, provider := range index.providers {
			// 先读版本，再取成员；并发更新最迟在下一次访问时重建。
			versions[name] = provider.Version()
			for _, proxy := range provider.Proxies() {
				members[proxy.Name()] = proxy
			}
		}
		index.membership, index.versions = &proxyMembership{members: members}, versions
	}
	return index.membership
}

func (p *readyProxyProvider) Initial() error {
	p.once.Do(func() {
		p.beforeInit()
		p.err = p.ProxyProvider.Initial()
	})
	return p.err
}
func (p *readyProxyProvider) Close() error {
	if c, ok := p.ProxyProvider.(io.Closer); ok {
		return c.Close()
	}
	return nil
}
func (p *readyProxyProvider) MarshalJSON() ([]byte, error) {
	if m, ok := p.ProxyProvider.(json.Marshaler); ok {
		return m.MarshalJSON()
	}
	return json.Marshal(map[string]any{"name": p.Name(), "count": p.Count()})
}

type readyRuleProvider struct {
	P.RuleProvider
	beforeInit func()
	once       sync.Once
	err        error
}

func (p *readyRuleProvider) Initial() error {
	p.once.Do(func() {
		p.beforeInit()
		p.err = p.RuleProvider.Initial()
	})
	return p.err
}
func (p *readyRuleProvider) Close() error {
	if c, ok := p.RuleProvider.(io.Closer); ok {
		return c.Close()
	}
	return nil
}
func (p *readyRuleProvider) MarshalJSON() ([]byte, error) {
	if m, ok := p.RuleProvider.(json.Marshaler); ok {
		return m.MarshalJSON()
	}
	return json.Marshal(map[string]any{"name": p.Name(), "count": p.Count()})
}

func guardProviderInitialization(cfg *config.Config, beforeInit func()) {
	for name, p := range cfg.Providers {
		cfg.Providers[name] = &readyProxyProvider{ProxyProvider: p, beforeInit: beforeInit}
	}
	for name, p := range cfg.RuleProviders {
		cfg.RuleProviders[name] = &readyRuleProvider{RuleProvider: p, beforeInit: beforeInit}
	}
}
func waitForProviders(cfg *config.Config) error {
	var firstError error
	for name, p := range cfg.Providers {
		if err := p.Initial(); err != nil {
			if firstError == nil {
				firstError = failure("PROVIDER_LOAD_FAILED", fmt.Sprintf("代理集合 %s 加载失败：%v", name, err), true)
			}
		}
	}
	for name, p := range cfg.RuleProviders {
		if err := p.Initial(); err != nil {
			if firstError == nil {
				firstError = failure("PROVIDER_LOAD_FAILED", fmt.Sprintf("规则集合 %s 加载失败：%v", name, err), true)
			}
		}
	}
	// 必须等所有初始化结束后才能恢复旧配置，避免迟到的 Initial 关闭同名旧连接。
	return firstError
}
func closeConfigProviders(cfg *config.Config) {
	for _, p := range cfg.Providers {
		if c, ok := p.(io.Closer); ok {
			_ = c.Close()
		}
	}
	for _, p := range cfg.RuleProviders {
		if c, ok := p.(io.Closer); ok {
			_ = c.Close()
		}
	}
}
