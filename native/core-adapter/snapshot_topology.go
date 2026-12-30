package coreadapter

import (
	"fmt"
	"slices"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/tunnel"
)

type snapshotOptions struct {
	KnownTopologyVersion string `json:"knownTopologyVersion"`
	OmitConnections      bool   `json:"omitConnections"`
}

type topologyIdentity struct {
	membership                                 *proxyMembership
	instance, profile, revision, testURL, mode string
	generation                                 uint64
}

// Engine.mu 保护缓存。已经交给调用方的数组可能正在锁外序列化，
// 所以成员表不可变，更新选择或延迟时按需复制相应切片。
type proxyTopology struct {
	identity      topologyIdentity
	version       string
	groups        []ProxyGroup
	nodes         []ProxyNode
	delayVersions []uint64
}

func (e *Engine) fillTopologyLocked(result *Snapshot, known string) {
	key := topologyIdentity{
		membership: currentProxyMembership(), instance: e.instanceID, generation: e.generation,
		profile: e.traffic.profile, revision: e.revision, testURL: e.settings.TestURL, mode: e.mode,
	}
	t := &e.topology
	fresh := t.identity != key
	if fresh {
		*t = buildProxyTopology(key)
	}
	if t.refresh(fresh) {
		e.topologySequence++
		t.version = fmt.Sprintf("%s:%d:%d", key.instance, key.generation, e.topologySequence)
	}
	result.TopologyVersion = t.version
	if known != "" && known == t.version {
		result.TopologyUnchanged = true
		return
	}
	result.Groups, result.Nodes = t.groups, t.nodes
}

// 仅发布新订阅或 provider 成员变化时才需要重新排序、枚举直接成员和读取协议元数据。
func buildProxyTopology(key topologyIdentity) proxyTopology {
	t := proxyTopology{identity: key, nodes: []ProxyNode{}, groups: []ProxyGroup{}}
	proxies := key.membership.members
	names := make([]string, 0, len(proxies))
	for name := range proxies {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		proxy := proxies[name]
		if isGroup(proxy.Type()) {
			group := snapshotProxyGroup(name, proxy)
			group.Source = "subscription"
			if builtInGlobal(proxy) {
				group.Source = "internal"
			}
			t.groups = append(t.groups, group)
		} else if !isBuiltinProxy(proxy) {
			info := proxy.ProxyInfo()
			t.nodes = append(t.nodes, ProxyNode{Name: name, Type: proxy.Type().String(), ProviderName: info.ProviderName, DialerProxy: info.DialerProxy})
		}
	}
	t.delayVersions = make([]uint64, len(t.nodes))
	return t
}

func (t *proxyTopology) refresh(fresh bool) bool {
	proxies := t.identity.membership.members
	groupsChanged := fresh
	if !fresh {
		for i, group := range t.groups {
			proxy := proxies[group.Name]
			adapter := proxy.Adapter()
			if live, ok := adapter.(outboundgroup.ProxyGroup); ok {
				// 自动组的实际出口和固定项可以在两次轮询之间自行变化。
				now := live.Now()
				if automatic, ok := adapter.(interface{ NodexFixed() string }); ok {
					fixed := automatic.NodexFixed()
					if now == group.Now && group.Fixed != nil && fixed == *group.Fixed {
						continue
					}
					group.Fixed = &fixed
				} else if now == group.Now {
					continue
				}
				group.Now = now
			} else {
				// 未暴露组接口的外部适配器不能证明数据未变，回退完整读取。
				current := snapshotProxyGroup(group.Name, proxy)
				current.Source = group.Source
				group = current
			}
			if !groupsChanged {
				t.groups = slices.Clone(t.groups)
				groupsChanged = true
			}
			t.groups[i] = group
		}
	}
	changed := groupsChanged
	if groupsChanged && !fresh {
		t.nodes = slices.Clone(t.nodes)
	}
	if groupsChanged {
		t.refreshSelections()
	}
	for i, node := range t.nodes {
		proxy := proxies[node.Name]
		if versioned, ok := proxy.(interface{ NodexDelayRevision() uint64 }); ok {
			// 先取代次再读历史，避免漏掉并发写入或恰好同耗时的复测。
			version := versioned.NodexDelayRevision()
			if !fresh && version == t.delayVersions[i] {
				continue
			}
			t.delayVersions[i] = version
		}
		if !changed {
			t.nodes = slices.Clone(t.nodes)
			changed = true
		}
		node.History, node.Delay, node.DelayStatus = proxy.DelayHistory(), nil, ""
		if value := proxy.LastDelayForTestUrl(t.identity.testURL); value > 0 && value < 65535 {
			node.Delay = &value
		} else if failedNodeDelayForURL(proxy, t.identity.testURL) {
			node.DelayStatus = "failed"
		}
		t.nodes[i] = node
	}
	return changed
}

func (t *proxyTopology) refreshSelections() {
	selected := make(map[string]string, len(t.groups))
	groups := make(map[string]ProxyGroup, len(t.groups))
	for _, group := range t.groups {
		selected[group.Now] = group.Name
		groups[group.Name] = group
	}
	static := tunnel.Proxies()
	protocols := make(map[string]string)
	for i := range t.nodes {
		node := &t.nodes[i]
		node.Group = selected[node.Name]
		node.Selected = node.Group != ""
		if dialer := node.DialerProxy; dialer != "" {
			protocol, found := protocols[dialer]
			if !found {
				protocol = snapshotDialerProtocol(dialer, static, groups)
				protocols[dialer] = protocol
			}
			node.DialerProtocol = protocol
		}
	}
}
