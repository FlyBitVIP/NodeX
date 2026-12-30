// 运行时并发补丁按上游文件摘要校验，支持正向应用和反向还原。
// 同一文件内按注册顺序应用补丁，每个匹配项需满足指定次数。
export function addRuntimePatches(patches) {
  function extend(file, hash, changes) {
    const previous = patches.find(([path]) => path === file);
    if (!previous) patches.push([file, hash, changes]);
    else {
      if (previous[1] !== hash) throw new Error(`${file} 模块版本不匹配`);
      previous[2].push(...changes);
    }
  }

  const atomicImport = ['import (', 'import (\n\t"github.com/metacubex/mihomo/common/atomic"'];
  // 每个入站都读取同一个已经发布的允许/拒绝列表。只在短暂读写期间持锁，
  // 不能在 accept、握手或任何外部请求期间阻塞配置发布。
  extend('adapter/inbound/ipfilter.go', 'ee87266cee609fb3799907b907cd4b26036d97c1fd54af80528af2b4cbc69ac0', [
    ['"net/netip"', '"net/netip"\n\t"sync"'],
    ['var lanAllowedIPs', `var nodexLANMu sync.RWMutex

func NodexSetLANAccess(allow, deny []netip.Prefix) {
	nodexLANMu.Lock()
	lanAllowedIPs, lanDisAllowedIPs = allow, deny
	nodexLANMu.Unlock()
}

var lanAllowedIPs`],
    ...['lanAllowedIPs', 'lanDisAllowedIPs'].flatMap(field => [
      [field + ' = prefixes', 'nodexLANMu.Lock()\n\t' + field + ' = prefixes\n\tnodexLANMu.Unlock()'],
      ['return ' + field, 'nodexLANMu.RLock()\n\tdefer nodexLANMu.RUnlock()\n\treturn ' + field],
    ]),
    ['return isAllowed(ipAddr)', 'nodexLANMu.RLock()\n\t\tdefer nodexLANMu.RUnlock()\n\t\treturn isAllowed(ipAddr)'],
  ]);
  extend('adapter/inbound/auth.go', '7bf77f4ab816f5e08feab3484d522f9c0ff3fea8149288d5e03682885dfa18af', [
    atomicImport,
    ['var skipAuthPrefixes []netip.Prefix', 'var skipAuthPrefixes atomic.TypedValue[[]netip.Prefix]'],
    ['skipAuthPrefixes = prefixes', 'skipAuthPrefixes.Store(prefixes)'],
    ['return skipAuthPrefixes', 'return skipAuthPrefixes.Load()'],
    ['prefixesContains(skipAuthPrefixes,', 'prefixesContains(skipAuthPrefixes.Load(),'],
  ]);
  extend('listener/auth/auth.go', 'b905164191c08b3b20379ae8b8c2ce99711a4a537133f4e9e736233f3ae042df', [
    atomicImport,
    ['authenticator auth.Authenticator\n}', 'authenticator atomic.TypedValue[auth.Authenticator]\n}'],
    ['return a.authenticator', 'return a.authenticator.Load()'],
    ['a.authenticator = authenticator', 'a.authenticator.Store(authenticator)'],
    ['return &authStore{authenticator}', 'a := &authStore{}\n\ta.SetAuthenticator(authenticator)\n\treturn a'],
  ]);
  extend('component/resolver/ip4p.go', '5a0f5107cf161f2714f26a113b050ee3f83026f9c2b103bc8ddaeca988e0833e', [
    atomicImport,
    ['ip4PEnable bool', 'ip4PEnable atomic.Bool'],
    ['return ip4PEnable', 'return ip4PEnable.Load()'],
    ['ip4PEnable = enableIP4PConvert', 'ip4PEnable.Store(enableIP4PConvert)'],
    ['if ip4PEnable {', 'if ip4PEnable.Load() {'],
  ]);
  extend('component/resolver/resolver.go', 'b3c418fa65fce62a71a73bad7544831d0ca6b7b470a7b809825124a84f8bc9f3', [
    ['DefaultHosts.Search(', 'NodexDNS().DefaultHosts.Search(', 3],
    [', DefaultResolver)', ', NodexDNS().DefaultResolver)', 8],
    ['if DefaultResolver != nil {\n\t\tgo DefaultResolver.', 'if active := NodexDNS().DefaultResolver; active != nil {\n\t\tgo active.', 2],
  ]);
  extend('component/resolver/host.go', '7beedff1bf770aa800e5026f5cd3cb9480378fa3a05c71519af1e638e2d565d8', [
    ['&& UseSystemHosts {', '&& NodexDNS().UseSystemHosts {'],
  ]);
  extend('component/resolver/service.go', 'bcaf54472255ad93db917aecb7a1cfc1c483430dc10a81ae9c9446b70de78272', [
    ['server := DefaultService;', 'server := NodexDNS().DefaultService;'],
  ]);
  extend('component/resolver/enhancer.go', '9c8762ca3fd5c615e6cf48fda562e525291e1ebf5b3be773321779886bb031a2', [
    ['mapper := DefaultHostMapper;', 'mapper := NodexDNS().DefaultHostMapper;', 9],
  ]);
  // 初始策略只在创建时设置。热更新通过单独的原子引用替换，手动和定时更新
  // 共用这一发布点。未变化或下载失败时 Fetcher 不调用 onUpdate。
  extend('rules/provider/provider.go', 'ec6e3ec5314b09bb33206ae0f01d1865533a406f718697cfeb0979445c004295', [
    atomicImport,
    ['strategy ruleStrategy\n}', `strategy ruleStrategy
	active atomic.TypedValue[ruleStrategy]
}

func (bp *baseProvider) current() ruleStrategy {
	if value := bp.active.Load(); value != nil {
		return value
	}
	return bp.strategy
}`],
    ['return bp.strategy.Count()', 'return bp.current().Count()'],
    ['return bp.strategy != nil && bp.strategy.Match(metadata, helper)', 's := bp.current()\n\treturn s != nil && s.Match(metadata, helper)'],
    ['Strategy() any {\n\treturn bp.strategy', 'Strategy() any {\n\treturn bp.current()'],
    ['rp.strategy.Count()', 'rp.current().Count()'],
    ['rp.strategy = strategy', `rp.active.Store(strategy)
		if sink, ok := tunnel.(interface{ NodexRuleUpdated(P.RuleProvider) }); ok {
			sink.NodexRuleUpdated(rp)
		}`],
  ]);
  extend('hub/executor/executor.go', 'a5a19f24a2d163c2ac0887b13077eadfc0328c51427fa7f809c2301733326c7d', [
    ['updateProxies(cfg.Proxies, cfg.Providers)\n\tupdateRules(cfg.Rules, cfg.SubRules, cfg.RuleProviders)',
      'tunnel.NodexApplyTables(cfg.Proxies, cfg.Providers, cfg.Rules, cfg.SubRules, cfg.RuleProviders)'],
    ['func updateDNS(c *config.DNS, generalIPv6 bool) {', 'func updateDNS(c *config.DNS, generalIPv6 bool) {\n\tdefer resolver.NodexPublishDNS()'],
    ['inbound.SetAllowedIPs(general.LanAllowedIPs)\n\tinbound.SetDisAllowedIPs(general.LanDisAllowedIPs)', 'inbound.NodexSetLANAccess(general.LanAllowedIPs, general.LanDisAllowedIPs)'],
  ]);
  extend('tunnel/tunnel.go', '9248f1e12b2db0abd17babcaf82a0b8333d76f44021ecabc62a41bd3c0b87771', [
    // 普通请求受模式切换和停机约束。固定上游和内部拨号忽略模式切换，仍受完整停机约束。
    ['func handleTCPConn(connCtx C.ConnContext) {', 'func handleTCPConn(connCtx C.ConnContext) {\n\trun := nodexLifetime.Load()\n\tselectedMode := mode.Load()'],
    ['selectedMode := mode.Load()\n\trouteCtx := selectedMode.contextFor(metadata)', 'routeCtx := selectedMode.contextFor(metadata)'],
    ['routeCtx := selectedMode.contextFor(metadata)\n\tproxy, rule, routeCtx, err :=',
      'routeCtx := run.ctx\n\tif followsRouteMode(metadata) {\n\t\trouteCtx = selectedMode.ctx\n\t}\n\tproxy, rule, routeCtx, err :='],
    ['if followsRouteMode(metadata) && mode.Load() != selectedMode {', 'if run != nodexLifetime.Load() || (followsRouteMode(metadata) && mode.Load() != selectedMode) {'],
    ['subRules = newSubRule', 'subRules = newSubRule\n\tnodexPublishLocked()'],
    ['providers = newProviders', 'providers = newProviders\n\tnodexPublishLocked()'],
    ...['proxies', 'providers', 'ruleProviders'].map(name => ['return ' + name + '\n}', 'return nodexPublished.Load().' + name + '\n}', 2]),
    ['return rules\n}', 'return nodexPublished.Load().rules\n}'],
    ['proxy, exist = proxies[', 'proxy, exist = Proxies()['],
    ['proxy = proxies[', 'proxy = Proxies()[', 2],
    ['adapter, ok := proxies[adapterName]', 'adapter, ok := Proxies()[adapterName]'],
    ['if sniffingEnable && snifferDispatcher.Enable() {', `configMux.RLock()
	sd, sniff := snifferDispatcher, sniffingEnable
	configMux.RUnlock()
	if sniff && sd.Enable() {`],
    ['snifferDispatcher.TCPSniff(conn, metadata)', 'sd.TCPSniff(conn, metadata)'],
    ['if snifferDispatcher.Enable() {\n\t\tconfigMux.Lock()\n\t\tsniffingEnable = b\n\t\tconfigMux.Unlock()', 'configMux.Lock()\n\tdefer configMux.Unlock()\n\tif snifferDispatcher.Enable() {\n\t\tsniffingEnable = b'],
    ['return sniffingEnable', 'configMux.RLock()\n\tdefer configMux.RUnlock()\n\treturn sniffingEnable'],
  ]);
  // 执行器以外的读路径一律读取已发布快照。避免并发读写解析器接口值、
  // hosts 指针及反查缓存，保留每个出站原本选用的解析器。
  const readers = [
    ['tunnel/tunnel.go', '9248f1e12b2db0abd17babcaf82a0b8333d76f44021ecabc62a41bd3c0b87771', {DefaultHosts: 4, DefaultResolver: 1}],
    ['adapter/outbound/base.go', '3fa3ca60847a87c524e300e182ef54d8bd8a8e0c949ff0aae784412704604bb0', {DefaultResolver: 1}],
    ['adapter/outbound/direct.go', 'f91eaec0e507227a88bdab1de05dd4f2ef0b9f92d5c0f3949897c65dee912ea3', {DefaultResolver: 1, DirectHostResolver: 3}],
    ['adapter/outbound/easytier.go', '0af6566a7eb4dc93037d21f1912d95cc88c75be912f6271d49ae521c493df23b', {ProxyServerHostResolver: 1}],
    ['adapter/outbound/ech.go', '2195ae67683dc6a166a439cd0ceef06b83fc26d9187ba9268c1b26fbe9a5d620', {ProxyServerHostResolver: 1}],
    ['adapter/outbound/hysteria2.go', 'cc75903a8a0b8e8c892b886a788bea2ab86fc375b8028c8e1e7ce9818267756b', {ProxyServerHostResolver: 3}],
    ['adapter/outbound/masque.go', '2171c23f72a9abfdc35c4b972a14e6c26f840d5feb65dd8a57b5119568554191', {DefaultResolver: 3}],
    ['adapter/outbound/mieru.go', '30f70cdb384e6edd5eee7d140c835df7ba2972344559e6f1177a44af273006b5', {ProxyServerHostResolver: 1}],
    ['adapter/outbound/openvpn.go', '6220b3d01b84e61dc9a4289e0a5128b76a42972ce0441d9e90869b48616eb82b', {DefaultResolver: 2}],
    ['adapter/outbound/tailscale.go', 'bc449c68d19f00b4141b31b02ebe0b2624bfa71b94a59327c6561ed681d4f1ca', {ProxyServerHostResolver: 1}],
    ['adapter/outbound/util.go', 'c42807c260a16bacc2cce5d9a1195cb38f76d8b6791a7c5c5c4fd9bfbf0a7d4b', {ProxyServerHostResolver: 1}],
    ['adapter/outbound/wireguard.go', '46fb1b10ebdc55a5e2f39c4550848cf4683b2e1e20875ebbed3071d7b88cd780', {DefaultResolver: 2}],
    ['adapter/outbound/zerotier.go', 'aab129fefccfca7546836cd51fec66c26184a7429db4a3f6632a7f121ae9e59d', {DefaultResolver: 2}],
    ['component/dialer/dialer.go', '48c2967fb764218796ea3796c361d97304062270fff3f287717223021c16724d', {ProxyServerHostResolver: 1}],
    ['component/easytier/platform.go', '8bbc156d928e3c9ffc69ee337ce062d1775bd948bcae85883b0c524cea917363', {ProxyServerHostResolver: 4}],
    ['hub/route/dns.go', '764f108e722683aa97af8e147f8847d6d4fe8147bfd8ea8c0d5bba1368f197c8', {DefaultResolver: 2}],
    ['hub/route/doh.go', 'f10191ed7fa4e7cb07e9ed771f015df69d49451317e959ee8be0a14af272a3ad', {DefaultResolver: 1}],
    ['listener/sing_hysteria2/server.go', 'b9a7bfa117e553346fbb0472d9794b79786c68ea8aacd23cb76fa2a44f050cce', {ProxyServerHostResolver: 3}],
  ];
  for (const [file, hash, fields] of readers) {
    extend(file, hash, Object.entries(fields).map(([name, amount]) =>
      ['resolver.' + name, 'resolver.NodexDNS().' + name, amount]));
  }
  // 同一次判断需要同时使用默认解析器与直连解析器，不能从两版配置各取一个。
  extend('adapter/outbound/direct.go', 'f91eaec0e507227a88bdab1de05dd4f2ef0b9f92d5c0f3949897c65dee912ea3', [
    ['staleIPv6 :=', 'activeDNS := resolver.NodexDNS()\n\tstaleIPv6 :='],
    ['resolver.NodexDNS().DirectHostResolver != resolver.NodexDNS().DefaultResolver', 'activeDNS.DirectHostResolver != activeDNS.DefaultResolver'],
    ['prefer, resolver.NodexDNS().DirectHostResolver)', 'prefer, activeDNS.DirectHostResolver)'],
  ]);
  extend('tunnel/tunnel.go', '9248f1e12b2db0abd17babcaf82a0b8333d76f44021ecabc62a41bd3c0b87771', [
    ['dialCtx = ctx\n\tif metadata.SpecialProxy', 'dialCtx = ctx\n\tactiveDNS := resolver.NodexDNS()\n\tif metadata.SpecialProxy'],
    ['if node, ok := resolver.NodexDNS().DefaultHosts.Search(metadata.Host, false); ok {\n\t\tmetadata.DstIP', 'if node, ok := activeDNS.DefaultHosts.Search(metadata.Host, false); ok {\n\t\tmetadata.DstIP'],
    ['resolver.NodexDNS().DefaultResolver.(interface {','activeDNS.DefaultResolver.(interface {'],
    ['resolver.ResolveIP(lookup, metadata.Host)', 'resolver.ResolveIPWithResolver(lookup, metadata.Host, activeDNS.DefaultResolver)'],
  ]);
}
