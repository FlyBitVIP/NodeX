import type {DnsRecord} from '@nodex/contracts';

/** 入口 DNS 阶段显示该次查询的完整应答，拨号观测和独立核对各自保留来源。 */
export function entryDnsAddressLists(answers: readonly string[], candidates?: readonly string[], reference: readonly string[] = []) {
  const observed = [...new Set(answers)];
  const resolved = new Set(candidates?.length ? candidates : observed);
  const addresses = [...resolved];
  // 完整应答与拨号结果可能重叠，也可能来自不同查询。
  const sameAnswer = observed.length === resolved.size && observed.every(ip => resolved.has(ip));
  const dialAnswers = sameAnswer ? [] : observed;
  const verified = [...new Set(reference)];
  return {addresses, dialAnswers, verified};
}

/** 原始应答与独立核对可能由不同 DNS 返回。按地址保留实际来源，再合并相同来源的展示行。 */
export function dnsAnswerGroups(item: Pick<DnsRecord, 'answers' | 'source' | 'cached' | 'upstream' | 'upstreams' | 'reference'>) {
  // 缓存记录的 upstream 可能仅反映当前配置，应答来源以逐地址记录为准。
  const original = item.cached ? undefined : item.upstream;
  const sources = new Map<string, Set<string>>();
  const originals = new Set(item.answers);
  for (const answer of originals) sources.set(answer, new Set(item.upstreams?.[answer] ?? (original ? [original] : [])));
  if (item.reference) {
    for (const address of item.reference.addresses) {
      const endpoints = sources.get(address) ?? new Set<string>();
      const endpoint = item.reference.upstreams?.[address];
      if (endpoint) endpoints.add(endpoint);
      sources.set(address, endpoints);
    }
  }
  const fallback = item.cached ? '缓存' : '未记录';
  const groups = new Map<string, string[]>();
  for (const [address, endpoints] of sources) {
    const server = [...endpoints].join('\n') || (originals.has(address) ? fallback : '未记录');
    const group = groups.get(server);
    if (group) group.push(address);
    else groups.set(server, [address]);
  }
  // 无 A 或 AAAA 记录时也显示返回空应答的服务器。
  if (!groups.size) groups.set(original || fallback, []);
  return Array.from(groups, ([server, answers]) => ({server, answers}));
}

/** 发起者与缓存各自展示，不把缓存命中误当成另一种解析用途。 */
export function dnsInitiatorLabel(item: Pick<DnsRecord, 'initiator' | 'category'>): string {
  if (item.initiator === 'manual-node') return '入口查询';
  const labels: Record<string, string> = {proxy: '节点入口', direct: '直连目标', app: '应用查询', rule: '规则查询', manual: '手动查询', other: '其他查询'};
  return labels[item.initiator] ?? (item.category === 'node' ? '节点入口' : item.category === 'direct' ? '直连目标' : '其他查询');
}

export function dnsSourceLabel(item: Pick<DnsRecord, 'source'>): string {
  switch (item.source) {
    case 'diagnosis': return '节点诊断查询';
    case 'lookup': return '内核解析结果';
    case 'upstream': return '上游应答';
    case 'cache': return '缓存记录';
    case 'exchange': return 'DNS 应答';
    default: return '';
  }
}

/** 按地址族区分 NODATA 和 NXDOMAIN，空应答与传输失败分别展示。 */
export function dnsEmptyAnswer(item: Pick<DnsRecord, 'type' | 'rcode'>): string {
  if (item.rcode === 'NXDOMAIN') return '域名不存在（NXDOMAIN）';
  if (item.rcode === 'NOERROR') {
    if (item.type === 'A') return '无 IPv4 记录';
    if (item.type === 'AAAA') return '无 IPv6 记录';
    return `无 ${item.type} 记录`;
  }
  return item.rcode ? `DNS 返回 ${item.rcode}` : '未返回解析结果';
}
