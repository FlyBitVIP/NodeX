package coreadapter

import (
	"github.com/metacubex/mihomo/adapter/outboundgroup"
	C "github.com/metacubex/mihomo/constant"
)

type selectionOptions struct {
	Group              string  `json:"group"`
	Name               string  `json:"name"`
	ExpectedRevision   string  `json:"expectedRevision"`
	ExpectedInstanceID string  `json:"expectedInstanceId"`
	ExpectedProfileID  string  `json:"expectedProfileId"`
	ExpectedGeneration *uint64 `json:"expectedGeneration"`
	SelectionOnly      bool    `json:"selectionOnly"`
}

func (o *selectionOptions) matches(e *Engine) bool {
	return (o.ExpectedRevision == "" || o.ExpectedRevision == e.revision) &&
		(o.ExpectedInstanceID == "" || o.ExpectedInstanceID == e.instanceID) &&
		(o.ExpectedProfileID == "" || o.ExpectedProfileID == e.traffic.profile) &&
		(o.ExpectedGeneration == nil || *o.ExpectedGeneration == e.generation)
}

type groupRetirer interface {
	NodexBeginRetireGroupConnections(string) func()
}

// 只让写操作等待上一批旧连接的 NAT 清理。查询、快照和测速不需要等。
func (e *Engine) waitForRetirementLocked() {
	for e.retiringConnections != nil {
		done := e.retiringConnections
		e.mu.Unlock()
		<-done
		e.mu.Lock()
	}
}

// 调用前必须已在锁内提交新选择、切换路由代次并摘下旧连接。
// 关闭回调可能调用子代理或等待 UDP 回写释放，因此在引擎锁外执行。
// 所有资源释放后再向客户端确认切换成功。
func (e *Engine) finishRetirementLocked(group, mode func()) {
	if group == nil && mode == nil {
		return
	}
	done := make(chan struct{})
	e.retiringConnections = done
	e.mu.Unlock()
	defer func() {
		e.mu.Lock()
		e.retiringConnections = nil
		close(done)
	}()
	if group != nil {
		group()
	}
	if mode != nil {
		mode()
	}
}

// Fallback 的健康检查最长可达五秒。检查只写目标自身的测速历史，不提交选择。
// 重新持锁后既检查配置，也检查对象身份，防止同名订阅、provider 热换或后来的点击被覆盖。
func (e *Engine) retestFallbackLocked(o *selectionOptions, proxy, member C.Proxy, fallback *outboundgroup.Fallback) error {
	if e.pendingFallbacks == nil {
		e.pendingFallbacks = make(map[string]*selectionOptions)
	}
	e.pendingFallbacks[o.Group] = o
	defer func() {
		if e.pendingFallbacks[o.Group] == o {
			delete(e.pendingFallbacks, o.Group)
		}
	}()
	current, generation := e.current, e.generation
	instance, revision, profile := e.instanceID, e.revision, e.traffic.profile
	func() {
		e.mu.Unlock()
		defer e.mu.Lock()
		fallback.NodexRetest(member)
	}()
	e.waitForRetirementLocked()
	if e.pendingFallbacks[o.Group] != o || e.current != current || e.generation != generation ||
		e.instanceID != instance || e.revision != revision || e.traffic.profile != profile ||
		e.state != "running" || e.desktopExited || allProxies()[o.Group] != proxy || groupMember(proxy, o.Name) != member {
		return failure("PROFILE_CHANGED", "运行配置或策略组选择已改变，已取消旧的复测结果", true)
	}
	return nil
}

func (e *Engine) selectProxyLocked(payload string) (any, error) {
	var options selectionOptions
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	if e.state != "running" {
		return nil, failure("NOT_RUNNING", "请先连接", false)
	}
	if !options.matches(e) {
		return nil, failure("PROFILE_CHANGED", "运行配置已改变，未修改策略组选择", true)
	}
	proxies := allProxies()
	proxy := proxies[options.Group]
	if proxy == nil {
		return nil, failure("GROUP_NOT_FOUND", "找不到策略组", false)
	}
	selector, selectable := proxy.Adapter().(interface {
		outboundgroup.SelectAble
		Now() string
	})
	group, tracked := proxy.(groupRetirer)
	if !selectable || !tracked {
		return nil, failure("GROUP_NOT_SELECTABLE", "此策略组不支持手动选择", false)
	}
	member := groupMember(proxy, options.Name)
	if member == nil {
		return nil, failure("NODE_NOT_FOUND", "该出口不是当前策略组的直接成员", false)
	}
	if options.Group == "GLOBAL" {
		if err := validateGlobalSelectionWithProxies(proxies, options.Name); err != nil {
			return nil, err
		}
	}
	fallback, isFallback := proxy.Adapter().(*outboundgroup.Fallback)
	previous := ""
	if isFallback {
		if err := e.retestFallbackLocked(&options, proxy, member, fallback); err != nil {
			return nil, err
		}
		// 只恢复仍有效的手选项，不能把自动选出的 Now 固定下来。
		previous = fallback.NodexFixed()
		fallback.ForceSet(options.Name)
	} else if err := selector.Set(options.Name); err != nil {
		return nil, failure("NODE_NOT_FOUND", err.Error(), false)
	}
	actual := selector.Now()
	if isFallback && (actual != options.Name || fallback.NodexFixed() != options.Name) {
		fallback.ForceSet(previous)
		if selected := fallback.Now(); previous != "" && selected != previous {
			return nil, failure("RESTORE_FAILED", "原节点也已失效，故障转移组已重新选择出口", true)
		}
		return nil, failure("NODE_UNAVAILABLE", "所选节点不可用，已恢复原选择", true)
	}
	if !builtInGlobal(proxy) {
		e.updateSelection = updateProxySelection{profile: e.traffic.profile, group: options.Group}
	}
	if actual == options.Name {
		e.finishRetirementLocked(group.NodexBeginRetireGroupConnections(options.Name), nil)
	}
	if options.SelectionOnly {
		return e.selectionResultLocked(options.Group, options.Name, proxy), nil
	}
	return e.snapshotLocked(), nil
}
