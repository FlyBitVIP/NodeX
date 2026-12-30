import {CLIENT_LIMITS, ROUTING_SERVICE_CATALOG} from '@nodex/contracts';
import type {GlobalRoutingScript, RoutingRule, SubscriptionProfile} from '@nodex/contracts';
import {record} from './native';
import {previewOverlay, yamlMap} from './profile-overlay';
import {presetProviderName} from './remote-rules';
import {routingNodeGroupCandidates} from './routing-groups';
import {checkedRoutingPlan, checkedRoutingScript, managedDefaultTarget, routingBuiltIns, routingNames} from './routing-plan';

/** 相同脚本已用于全部订阅时延续其状态，其余草稿保留并等待用户决定是否全局启用。 */
export function migrateGlobalScripts(profiles: readonly SubscriptionProfile[]): GlobalRoutingScript[] {
  const found = new Map<string, {script: GlobalRoutingScript; active: number}>();
  for (const profile of profiles) {
    if (!profile.routingScriptOverride) continue;
    const {source, options, enabled} = checkedRoutingScript(profile.routingScriptOverride);
    const key = JSON.stringify([source, Object.entries(options).sort()]);
    let entry = found.get(key);
    if (!entry) {
      const name = profile.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      entry = {script: {id: `old-script-${found.size + 1}`, name: (name ? `旧脚本 · ${name}` : '旧脚本').slice(0, CLIENT_LIMITS.scriptNameLength).trimEnd(),
        source, options, enabled: false}, active: 0};
      found.set(key, entry);
    }
    if (enabled && profile.routingScriptOutput) entry.active++;
  }
  return [...found.values()].map(({script, active}) => ({...script, enabled: active === profiles.length}));
}

/** 迁移时将托管服务和共享规则展开为可编辑列表，脚本与草稿分别保存。 */
export function migrateRoutingPlan(profile: SubscriptionProfile, shared: readonly RoutingRule[], globalOverride?: string): SubscriptionProfile {
  if (!profile.routingPlan) return profile;
  const plan = checkedRoutingPlan(profile.routingPlan);
  const {routingPlan: _old, ...next} = profile;
  if (!next.routingScriptOverride && plan.script) next.routingScriptOverride = {...plan.script, enabled: plan.mode === 'script'};
  if (!next.routingScriptOverride?.enabled) delete next.routingScriptOutput;
  if (plan.mode !== 'managed' || !plan.managed) return next;

  const original = yamlMap(profile.config, true).data;
  const effective = previewOverlay(previewOverlay(original, globalOverride, true), profile.customOverride, true);
  const targets = new Set<string>([...routingBuiltIns, ...routingNames(effective['proxy-groups']), ...routingNames(effective.proxies)]);
  const customGroups = [...(next.routingNodeGroups ?? [])];
  for (const group of customGroups) targets.add(group.name);
  const groupName = managedDefaultTarget(original);
  const members = groupName ? routingNodeGroupCandidates(original) : [];
  if (groupName && members.length && !targets.has(groupName) &&
    (plan.managed.services.some(service => service.target === groupName) || shared.length > 0 && plan.managed.fallback === groupName)) {
    customGroups.push({name: groupName, id: 'old-managed-group', nodes: members});
    targets.add(groupName);
  }
  if (customGroups.length) next.routingNodeGroups = customGroups;

  const providers = new Set([...Object.keys(record(effective['rule-providers'])), ...(profile.remoteRuleProviders ?? []).map(item => item.name)]);
  const subRules = new Set(Object.keys(record(effective['sub-rules'])));
  const disabled = new Set(profile.finalRuleDisables ?? []);
  const rules = [...(next.routingRules ?? [])];
  const ids = new Set(rules.map(rule => rule.id));
  let sequence = 0;
  const append = (rule: Omit<RoutingRule, 'id'>) => {
    let id: string;
    do {id = `migrated-routing-${++sequence}`;} while (ids.has(id));
    ids.add(id);
    rules.push({...rule, id});
  };
  const previouslyDisabled = (source: string, raw: string, id: string) => disabled.has(JSON.stringify([source, raw, 0, id]));
  for (const rule of shared) {
    const target = rule.type === 'SUB-RULE' || targets.has(rule.target) ? rule.target : plan.managed.fallback;
    const valid = rule.type === 'SUB-RULE' ? subRules.has(target) : targets.has(target);
    const raw = [rule.type, rule.value, target, ...(rule.noResolve ? ['no-resolve'] : [])].join(',');
    append({...rule, target, enabled: rule.enabled && valid && (rule.type !== 'RULE-SET' || providers.has(rule.value)) &&
      !previouslyDisabled('共享', raw, rule.id)});
  }
  for (const service of plan.managed.services) {
    const {target} = service;
    const enabled = service.enabled && targets.has(target);
    const preset = ROUTING_SERVICE_CATALOG.find(item => item.id === service.preset);
    if (preset) {
      const inactive = (domain: string) => previouslyDisabled('托管', `DOMAIN-SUFFIX,${domain},${target}`, service.id);
      if (preset.domains.some(inactive)) {
        for (const domain of preset.domains) append({type: 'DOMAIN-SUFFIX', value: domain, target, enabled: enabled && !inactive(domain)});
      } else append({type: 'RULE-SET', value: presetProviderName(preset.id), target, enabled});
    }
    for (const provider of service.providers ?? []) {
      append({type: 'RULE-SET', value: provider, target, enabled: enabled && providers.has(provider) &&
        !previouslyDisabled('托管', `RULE-SET,${provider},${target}`, service.id)});
    }
  }
  // 迁移时排除自动生成的 MATCH，未匹配的流量交由订阅规则处理。
  if (rules.length) next.routingRules = rules;
  return next;
}
