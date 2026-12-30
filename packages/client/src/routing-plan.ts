import {CLIENT_LIMITS, ROUTING_SERVICE_CATALOG} from '@nodex/contracts';
import type {GlobalRoutingScript, RoutingPlan, RoutingPlanDiff, RoutingScriptOutput, RoutingScriptOverride, SubscriptionProfile} from '@nodex/contracts';
import {ClientError, record} from './native';
import {yamlMap} from './profile-overlay';

type Mapping = Record<string, unknown>;
export const routingBuiltIns = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'] as const;
const reservedNames = new Set<string>([...routingBuiltIns, 'GLOBAL', 'COMPATIBLE']);
const catalog = new Map(ROUTING_SERVICE_CATALOG.map(service => [service.id, service]));
const selector = 'Nodex 默认代理';
const routeFields = ['proxy-groups', 'rule-providers', 'rules'] as const;
const savedURL = 'nodex:stored-routing-url';

export function routingName(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 512 &&
    !/[,\u0000-\u001f\u007f]/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
}

const invalid = (message: string) => new ClientError(message, 'INVALID_ROUTING_PLAN');
const strictMap = (value: unknown): value is Mapping => !!value && typeof value === 'object' && !Array.isArray(value);
export function checkedRoutingPlan(input: unknown): RoutingPlan {
  const {mode, managed, script} = record(input);
  if (mode !== 'subscription' && mode !== 'managed' && mode !== 'script') throw invalid('分流模式无效');
  const plan: RoutingPlan = {mode};
  if (managed !== undefined || mode === 'managed') {
    const {fallback, services} = record(managed);
    if (!routingName(fallback) || !Array.isArray(services) || services.length > 200) throw invalid('请为托管分流选择默认出口');
    if (fallback === 'PASS') throw invalid('托管分流的默认出口必须能直接处理请求');
    const ids = new Set<string>();
    plan.managed = {fallback, services: services.map((value, index) => {
      const {id, name, target, enabled, preset, providers} = record(value);
      if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || ids.has(id) ||
        !routingName(name) || !routingName(target) || typeof enabled !== 'boolean' ||
        preset !== undefined && (typeof preset !== 'string' || !catalog.has(preset)) ||
        providers !== undefined && (!Array.isArray(providers) || providers.length > 50 || !providers.every(routingName)) ||
        !preset && (!Array.isArray(providers) || providers.length === 0)) {
        throw invalid(`第 ${index + 1} 项服务的名称、出口或规则集无效`);
      }
      ids.add(id);
      return {id, name, target, enabled, ...(typeof preset === 'string' && {preset}),
        ...(Array.isArray(providers) && {providers: [...new Set<string>(providers)]})};
    })};
  }
  if (script !== undefined || mode === 'script') {
    const {source, options} = checkedRoutingScript({...record(script), enabled: mode === 'script'});
    plan.script = {source, options};
  }
  return plan;
}

export function checkedRoutingScript(input: unknown): RoutingScriptOverride {
  const {source, options, enabled} = record(input);
  if (typeof enabled !== 'boolean' || typeof source !== 'string' || source.length > CLIENT_LIMITS.scriptUnits ||
    enabled && !source.trim() || !strictMap(options)) throw invalid('脚本覆写需要有效的本地 JavaScript 和选项');
  const entries = Object.entries(options);
  if (entries.length > 64 || !entries.every(([key, value]) => /^[a-z_][a-z_\d]{0,63}$/i.test(key) && typeof value === 'boolean' && routingName(key))) {
    throw invalid('脚本选项需要由有效名称及布尔值组成');
  }
  return {enabled, source, options: Object.fromEntries(entries) as Record<string, boolean>};
}

export function checkedGlobalRoutingScript(input: unknown): GlobalRoutingScript {
  const {id, name} = record(input);
  if (typeof id !== 'string' || !/^[a-z\d_.-]{1,128}$/i.test(id) || !routingName(id) ||
    typeof name !== 'string' || !name.trim() || /[\u0000-\u001f\u007f]/.test(name) || name.trim().length > CLIENT_LIMITS.scriptNameLength) {
    throw invalid(`脚本名称不能为空，且不能超过 ${CLIENT_LIMITS.scriptNameLength} 个字符`);
  }
  return {id, name: name.trim(), ...checkedRoutingScript(input)};
}

export function checkedGlobalRoutingScripts(input: unknown): GlobalRoutingScript[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw invalid('脚本覆写列表无效');
  const scripts = input.map(checkedGlobalRoutingScript);
  if (new Set(scripts.map(script => script.id)).size !== scripts.length) throw invalid('脚本覆写编号重复');
  return scripts;
}

export function checkedRoutingScriptOutput(value: unknown): RoutingScriptOutput {
  const {groups, providers, rules} = record(value);
  if (!Array.isArray(groups) || groups.length > 1500 || !groups.every(group => strictMap(group) && routingName(group.name)) ||
    !strictMap(providers) || Object.keys(providers).length > 1500 || !Object.keys(providers).every(routingName) ||
    !Array.isArray(rules) || rules.length > 15000 || !rules.every(rule => typeof rule === 'string' && rule.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(rule))) {
    throw invalid('脚本需返回有效的 proxy-groups、rule-providers 和 rules');
  }
  return {groups, providers, rules};
}

export function routingNames(value: unknown): string[] {
  return Array.isArray(value) ? value.map(item => record(item).name).filter(routingName) : [];
}

export function managedDefaultTarget(original: Mapping): string | undefined {
  if (!routingNames(original.proxies).some(name => !reservedNames.has(name)) &&
    !Object.keys(record(original['proxy-providers'])).some(routingName)) return;
  const occupied = new Set([...routingNames(original['proxy-groups']), ...routingNames(original.proxies), ...reservedNames]);
  let name = selector;
  for (let suffix = 2; occupied.has(name); suffix++) name = `${selector} ${suffix}`;
  return name;
}

/** 本地脚本只接收路由字段以及节点的名称、类型。服务端地址、账号和订阅鉴权不进入脚本。 */
export function routingScriptInput(profile: SubscriptionProfile, previous?: RoutingScriptOutput) {
  const config = yamlMap(profile.config, true).data;
  const sourceGroups = previous?.groups ?? config['proxy-groups'];
  const groups = Array.isArray(sourceGroups) ? sourceGroups.map(item => {
    const group = record(item);
    // 组的测速 URL 也可能携带私有参数。
    const {url, ...definition} = group;
    return {...definition, ...(url !== undefined && {url: savedURL})};
  }) : [];
  const providers = Object.fromEntries(Object.entries(previous?.providers ?? record(config['rule-providers'])).map(([name, item]) => {
    const {header, headers, url, path, ...definition} = record(item);
    return [name, {...definition, ...(url !== undefined && {url: savedURL}), ...(path !== undefined && {path: 'nodex:stored-routing-path'})}];
  }));
  return {'proxy-groups': groups, 'rule-providers': providers, rules: previous?.rules ?? config.rules ?? [],
    proxies: Array.isArray(config.proxies) ? config.proxies.map(item => {
      const {name, type} = record(item);
      return {name, type};
    }) : [], 'proxy-provider-names': Object.keys(record(config['proxy-providers']))};
}

/** 后续脚本只能看到前一份结果的路由字段，可按原名继续沿用前一步设置的 URL。 */
export function chainRoutingScriptOutput(previous: RoutingScriptOutput | undefined, next: RoutingScriptOutput) {
  return previous ? restoreRoutingURLs({'proxy-groups': previous.groups, 'rule-providers': previous.providers}, next) : next;
}

/** 只有同名条目可恢复本地保存的 URL 和鉴权头。派生结果自身也不保存这些凭据。 */
function restoreRoutingURLs(original: Mapping, output: RoutingScriptOutput): RoutingScriptOutput {
  const before = record(original['rule-providers']);
  const providers = Object.fromEntries(Object.entries(output.providers).map(([name, item]) => {
    const old = record(before[name]), next = record(item);
    const useURL = next.url === savedURL;
    const usePath = next.path === 'nodex:stored-routing-path';
    if (!useURL && !usePath) return [name, item];
    if (useURL && (typeof old.url !== 'string' || !Object.hasOwn(before, name))) throw invalid(`规则集「${name}」没有可复用的订阅地址`);
    if (usePath && (typeof old.path !== 'string' || !Object.hasOwn(before, name))) throw invalid(`规则集「${name}」没有可复用的缓存路径`);
    return [name, {...next, ...(usePath && {path: old.path}), ...(useURL && {
      url: old.url, ...(old.header !== undefined && {header: old.header}), ...(old.headers !== undefined && {headers: old.headers}),
    })}];
  }));
  const originalGroups = new Map((Array.isArray(original['proxy-groups']) ? original['proxy-groups'] : [])
    .map(item => [record(item).name, record(item).url]));
  const groups = output.groups.map(group => {
    if (group.url !== savedURL) return group;
    const url = originalGroups.get(group.name);
    if (typeof url !== 'string') throw invalid(`策略组「${group.name}」没有可复用的订阅测速地址`);
    return {...group, url};
  });
  return {...output, groups, providers};
}

/** 完整替换脚本产生的三项基础路由配置。其余订阅字段和后续覆写层照常保留。 */
export function routingBase(profile: SubscriptionProfile, original: Mapping): Mapping {
  if (!profile.routingScriptOutput) return original;
  const output = restoreRoutingURLs(original, checkedRoutingScriptOutput(profile.routingScriptOutput));
  return {...original, [routeFields[0]]: output.groups, [routeFields[1]]: output.providers, [routeFields[2]]: output.rules};
}

export function routingPlanDiff(before: Mapping, after: Mapping) {
  const labels = (items: unknown) => new Map(Array.isArray(items) ?
    items.flatMap(item => routingName(record(item).name) ? [[String(record(item).name), JSON.stringify(item)] as const] : []) : []);
  const diff = (previous: Map<string, string>, current: Map<string, string>): RoutingPlanDiff => ({
    added: [...current.keys()].filter(name => !previous.has(name)),
    removed: [...previous.keys()].filter(name => !current.has(name)),
    changed: [...current.keys()].filter(name => previous.has(name) && previous.get(name) !== current.get(name)),
  });
  const rules = (items: unknown) => {
    const entries = new Map<string, string>();
    const counts = new Map<string, number>();
    if (!Array.isArray(items)) return entries;
    for (const [index, raw] of items.entries()) {
      if (typeof raw !== 'string') continue;
      const seen = counts.get(raw) ?? 0;
      counts.set(raw, seen + 1);
      entries.set(seen ? `${raw}（第 ${seen + 1} 条）` : raw, String(index));
    }
    return entries;
  };
  const providers = (data: Mapping) => new Map(Object.entries(record(data['rule-providers'])).map(([name, value]) => [name, JSON.stringify(value)]));
  return {groups: diff(labels(before['proxy-groups']), labels(after['proxy-groups'])),
    rules: diff(rules(before.rules), rules(after.rules)), providers: diff(providers(before), providers(after))};
}
