package coreadapter

import (
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/rules"
	ruleprovider "github.com/metacubex/mihomo/rules/provider"
	"github.com/metacubex/mihomo/tunnel"
	"go.yaml.in/yaml/v3"
)

const builtInRuleSourceKey = "x-nodex-builtin-source"

var builtInRuleDownloads sync.Map

type builtInRuleStrategy struct{ P.RuleProvider }

// 运行匹配通过原子快照切换完整的 Mihomo 规则策略，不阻塞正在匹配的流量。
// 内置规则初始化只读本机缓存。缺少缓存或缓存损坏时，沿用安装包内的规则。
type builtInRuleProvider struct {
	P.RuleProvider
	path    string
	current atomic.Pointer[builtInRuleStrategy]
}

func (p *builtInRuleProvider) Match(metadata *C.Metadata, helper C.RuleMatchHelper) bool {
	return p.current.Load().Match(metadata, helper)
}

func (p *builtInRuleProvider) Count() int {
	return p.current.Load().Count()
}

func (p *builtInRuleProvider) Strategy() any {
	return p.current.Load().Strategy()
}

func validBuiltInRuleRequest(request remoteRuleRequest) bool {
	id, ok := strings.CutPrefix(request.Name, "nodex-preset-")
	if !ok || len(id) == 0 || len(id) > 50 || strings.ContainsFunc(id, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-')
	}) {
		return false
	}
	return request.Interval == 0 && request.Format == "text" &&
		(request.Behavior == "domain" || request.Behavior == "classical") && len(request.Headers) == 0
}

func parseBuiltInRuleProvider(request remoteRuleRequest, data []byte) (P.RuleProvider, error) {
	entries, err := ruleSetTextEntries(data, request.Behavior, request.Format)
	if err != nil {
		return nil, err
	}
	behavior, err := P.ParseBehavior(request.Behavior)
	if err != nil {
		return nil, err
	}
	provider := ruleprovider.NewInlineProvider(request.Name, behavior, entries, rules.ParseRule)
	if provider.Count() == 0 {
		return nil, errors.New("规则集没有可用规则")
	}
	return provider, nil
}

func installBuiltInRuleProvider(cfg *config.Config, dataDir, name, address string, node *yaml.Node) error {
	fallback := cfg.RuleProviders[name]
	if fallback == nil || fallback.VehicleType() != P.Inline {
		return nil
	}
	if _, err := remoteRuleURL(address); err != nil {
		return err
	}
	var definition struct {
		Format string `yaml:"format"`
	}
	if err := node.Decode(&definition); err != nil {
		return err
	}
	request := remoteRuleRequest{BuiltIn: true, Name: name, Behavior: strings.ToLower(fallback.Behavior().String()), Format: definition.Format}
	request.URL = address
	if !validBuiltInRuleRequest(request) {
		return errors.New("内置规则集参数无效")
	}
	path, err := request.cachePath(http.Header(nil))
	if err != nil {
		return err
	}
	path = filepath.Join(remoteRuleDataDir(dataDir), path)
	provider := &builtInRuleProvider{RuleProvider: fallback, path: path}
	initial := fallback
	if data, _, err := readBoundedRuleCache(path); err == nil {
		if cached, err := parseBuiltInRuleProvider(request, data); err == nil {
			initial = cached
		}
	}
	provider.current.Store(&builtInRuleStrategy{initial})
	cfg.RuleProviders[name] = provider
	return nil
}

func (e *Engine) activeBuiltInRulesLocked(name, path string) *builtInRuleProvider {
	if e.state != "running" || e.current == nil {
		return nil
	}
	active, ok := unwrapProvider(e.current.RuleProviders[name]).(*builtInRuleProvider)
	if !ok || active.path != path {
		return nil
	}
	return active
}

func (e *Engine) activeBuiltInRules(name, path string) *builtInRuleProvider {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.activeBuiltInRulesLocked(name, path)
}

func (e *Engine) publishBuiltInRules(name, path string, next P.RuleProvider) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if p := e.activeBuiltInRulesLocked(name, path); p != nil {
		p.current.Store(&builtInRuleStrategy{next})
		tunnel.Tunnel.NodexRuleUpdated(p)
		e.egressCache = nil
		tunnel.Tunnel.RuleUpdateCallback().Emit(p)
	}
}
