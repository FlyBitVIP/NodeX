package coreadapter

import (
	"encoding/json"
	"runtime"
	"sort"
	"time"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/adapter/provider"
	"github.com/metacubex/mihomo/common/observable"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/log"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

func parseMode(mode string) (tunnel.TunnelMode, error) {
	value, ok := tunnel.ModeMapping[mode]
	if !ok {
		return tunnel.Rule, failure("INVALID_MODE", "模式仅支持 rule、global、direct", false)
	}
	return value, nil
}

func mihomoLogSubscription() observable.Subscription[log.Event] { return log.Subscribe() }

func (e *Engine) snapshotLocked() Snapshot {
	return e.snapshotWithOptionsLocked(snapshotOptions{})
}

func (e *Engine) snapshotWithOptionsLocked(options snapshotOptions) Snapshot {
	up, down := statistic.DefaultManager.Now()
	upTotal, downTotal := statistic.DefaultManager.Total()
	if upTotal < e.upBase {
		upTotal = e.upBase
	}
	if downTotal < e.downBase {
		downTotal = e.downBase
	}
	if up > e.upPeak {
		e.upPeak = up
	}
	if down > e.downPeak {
		e.downPeak = down
	}
	now := time.Now()
	snapshot := Snapshot{CoreVersion: CoreVersion, CoreCommit: CoreCommit, InstanceID: e.instanceID, State: e.state, Generation: e.generation, Revision: e.revision, Mode: e.mode,
		SystemProxy: e.systemProxy, Tun: tunActive(), AllowLAN: e.allowLAN, Port: e.port, LocalIP: e.localLANAddress(now),
		Up: up, Down: down, UploadTotal: upTotal - e.upBase, DownloadTotal: downTotal - e.downBase,
		UpPeak: e.upPeak, DownPeak: e.downPeak, Memory: statistic.DefaultManager.Memory(),
		MemorySource: "core_process_rss", SampledAt: now.UTC().Format(time.RFC3339Nano),
		Groups: []ProxyGroup{}, Nodes: []ProxyNode{}, Connections: []ConnectionRecord{},
		Capabilities: map[string]bool{"proxy": true, "tun": platformTunSupported(), "systemProxy": platformSystemProxySupported(), "lan": runtime.GOOS == "windows" || runtime.GOOS == "android" || runtime.GOOS == "linux", "logs": true, "connections": true, "delay": true, "fullValidationIsolated": e.validator != nil},
		LastError:    e.lastError}
	snapshot.Capabilities["resources"] = true
	// 此版本的 core.start 自行合成订阅覆写、完整解析配置，并在监听和 provider 就绪后返回。
	snapshot.Capabilities["startValidatesProfile"] = true
	snapshot.Capabilities["profileHotReload"] = true
	snapshot.Capabilities["atomicRouteMode"] = true
	snapshot.Capabilities["selectorSelectionsOnStart"] = true
	snapshot.Capabilities["dnsQuery"] = true
	snapshot.Capabilities["dnsRecords"] = true
	snapshot.Capabilities["requestHistory"] = true
	snapshot.Capabilities["connectionManagement"] = true
	snapshot.Capabilities["routingRuleControl"] = true
	snapshot.Capabilities["settings"] = true
	snapshot.Capabilities["tunSettings"] = runtime.GOOS == "windows" || runtime.GOOS == "linux"
	snapshot.Capabilities["nodeDiagnosis"] = true
	snapshot.Capabilities["previewDelay"] = true
	snapshot.Capabilities["previewDelaySettingsReuse"] = true
	snapshot.Capabilities["previewDelayBatch"] = true
	snapshot.Capabilities["egress"] = true
	snapshot.Capabilities["logsClear"] = true
	snapshot.Ports = configPorts(e.current)
	if e.dnsListener != nil {
		snapshot.DNSListen = e.dnsListener.address
	}
	if e.portFallback != nil {
		value := *e.portFallback
		snapshot.PortFallback = &value
	}
	snapshot.Capabilities["portMixed"] = true
	snapshot.Capabilities["portHttp"] = true
	snapshot.Capabilities["portSocks"] = true
	snapshot.Capabilities["portRedir"] = redirPortsSupported()
	snapshot.Capabilities["portTproxy"] = tproxyPortsSupported()
	snapshot.Capabilities["startup"] = runtime.GOOS == "windows"
	if !e.startedAt.IsZero() {
		snapshot.StartedAt = e.startedAt.UTC().Format(time.RFC3339Nano)
	}
	e.dnsMu.Lock()
	snapshot.RecordCounts.DNS = len(e.dnsRecords)
	e.dnsMu.Unlock()
	if e.state != "running" {
		snapshot.RecordCounts.Requests = e.recentRequestCount()
		snapshot.Up = 0
		snapshot.Down = 0
		return snapshot
	}
	snapshot.ProfileID = e.traffic.profile
	e.fillTopologyLocked(&snapshot, options.KnownTopologyVersion)
	snapshot.Connections = e.connectionRecordsWithDetails(&snapshot.RecordCounts, !options.OmitConnections)
	snapshot.RecordCounts.Requests = e.recentRequestCount()
	return snapshot
}

// 与 Mihomo 的按名称拨号一致，入口引用先查静态出站；入口组可以选中 provider 的成员。
// 沿同一快照的组选择解析协议。负载均衡等没有唯一入口的组保留组类型供界面展示。
func snapshotDialerProtocol(name string, static map[string]C.Proxy, groups map[string]ProxyGroup) string {
	// 自建链路也可以引用另一条链路。沿当前成员继续追到第一跳，循环或缺失时不能猜协议。
	seen := make(map[string]bool)
	for !seen[name] {
		seen[name] = true
		proxy := static[name]
		if proxy == nil {
			return ""
		}
		if !isGroup(proxy.Type()) {
			if dialer := proxy.ProxyInfo().DialerProxy; dialer != "" {
				name = dialer
				continue
			}
			return proxy.Type().String()
		}
		group, ok := groups[name]
		if !ok || group.Now == "" || group.Type == C.LoadBalance.String() || group.Type == C.Relay.String() {
			return proxy.Type().String()
		}
		next := ""
		for _, member := range group.Members {
			if member.Name == group.Now {
				if member.Kind != "group" && static[member.Name] == nil {
					return member.Type
				}
				next = member.Name
				break
			}
		}
		if next == "" {
			return proxy.Type().String()
		}
		name = next
	}
	return ""
}

// 最近延迟的哨兵值同时表示未测速和失败。确认当前测速地址有失败记录后才返回失败状态。
func failedNodeDelayForURL(proxy C.Proxy, url string) bool {
	if proxy.AliveForTestUrl(url) {
		return false
	}
	if reader, ok := proxy.(interface{ DelayHistoryForTestUrl(string) []C.DelayHistory }); ok {
		history := reader.DelayHistoryForTestUrl(url)
		return len(history) > 0 && history[len(history)-1].Delay == 0
	}
	state, found := proxy.ExtraDelayHistories()[url]
	return found && !state.Alive && len(state.History) > 0 && state.History[len(state.History)-1].Delay == 0
}

// 高频快照只读取成员顺序和当前选择。Mihomo 的 Proxies/Now 都不会触发新的健康检查。
func snapshotProxyGroup(name string, proxy C.Proxy) ProxyGroup {
	adapter := proxy.Adapter()
	_, selectable := adapter.(outboundgroup.SelectAble)
	group := ProxyGroup{Name: name, Type: proxy.Type().String(), All: []string{}, Members: []ProxyGroupMember{}, Selectable: selectable}
	groupAdapter, ok := adapter.(outboundgroup.ProxyGroup)
	if !ok {
		// 未提供分组接口的适配器继续遵循它自身的序列化格式。
		if data, err := adapter.MarshalJSON(); err == nil {
			_ = json.Unmarshal(data, &group)
			group.Name = name
		}
		return group
	}
	members := directGroupMembers(proxy)
	group.All = make([]string, len(members))
	group.Members = make([]ProxyGroupMember, len(members))
	for i, member := range members {
		group.All[i] = member.Name()
		kind := "node"
		if isGroup(member.Type()) {
			kind = "group"
		} else if isBuiltinProxy(member) {
			kind = "builtin"
		}
		group.Members[i] = ProxyGroupMember{Name: member.Name(), Type: member.Type().String(), Kind: kind}
	}
	group.Now = groupAdapter.Now()
	if automatic, ok := adapter.(interface{ NodexFixed() string }); ok {
		// Now 可能使故障转移组清除已失效的手动选择，随后再返回固定项。
		fixed := automatic.NodexFixed()
		group.Fixed = &fixed
	}
	return group
}

// 只有 Mihomo 保留的名称与对应适配器是内置出口。配置自定义的 direct、
// reject、dns 等适配器仍是可测速的命名节点；provider 节点也有独立身份。
func isBuiltinProxy(proxy C.Proxy) bool {
	var kind C.AdapterType
	switch proxy.Name() {
	case "DIRECT":
		kind = C.Direct
	case "REJECT":
		kind = C.Reject
	case "REJECT-DROP":
		kind = C.RejectDrop
	case "COMPATIBLE":
		kind = C.Compatible
	case "PASS":
		kind = C.Pass
	case "PASS-RULE":
		kind = C.PassRule
	default:
		return false
	}
	return proxy.Type() == kind && proxy.ProxyInfo().ProviderName == ""
}

// GLOBAL 在全局模式真实参与路由，不能删除；仅区分它是否由订阅定义。
func builtInGlobal(proxy C.Proxy) bool {
	if proxy == nil || proxy.Name() != "GLOBAL" {
		return false
	}
	group, ok := proxy.Adapter().(outboundgroup.ProxyGroup)
	if !ok {
		return false
	}
	for _, p := range group.Providers() {
		if p.Name() == provider.ReservedName {
			return true
		}
	}
	return false
}

func isGroup(kind C.AdapterType) bool {
	return kind == C.Selector || kind == C.Fallback || kind == C.URLTest || kind == C.LoadBalance || kind == C.Relay
}

func (e *Engine) connectionRecords(counts *RecordCounts) []ConnectionRecord {
	return e.connectionRecordsWithDetails(counts, true)
}

func (e *Engine) connectionRecordsWithDetails(counts *RecordCounts, details bool) []ConnectionRecord {
	result := make([]ConnectionRecord, 0)
	statistic.DefaultManager.Range(func(c statistic.Tracker) bool {
		if counts == nil && len(result) >= 500 {
			return false
		}
		info := c.Info()
		if info == nil || info.Metadata == nil {
			return true
		}
		if counts != nil {
			// 明细最多传输 500 条，计数与已观测请求仍要覆盖其余连接。
			e.recentRequests.observe(info)
			counts.Connections++
			switch info.Metadata.NetWork {
			case C.TCP:
				counts.TCP++
			case C.UDP:
				counts.UDP++
			}
			if !details || len(result) >= 500 {
				return true
			}
		}
		result = append(result, connectionRecord(info))
		return true
	})
	sort.Slice(result, func(i, j int) bool { return result[i].StartedAt > result[j].StartedAt })
	return result
}
