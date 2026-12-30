import {parseDocument} from 'yaml';
import {CLIENT_LIMITS, type SubscriptionProfile} from '@nodex/contracts';
import {ClientError} from './native';

type Mapping = Record<string, unknown>;
const mapping = (value: unknown): value is Mapping => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (obj: Mapping, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

export function yamlMap(text: string, merge = false) {
  const doc = parseDocument(text, {uniqueKeys: true, merge});
  if (doc.errors.length) throw new ClientError(doc.errors[0].message, 'INVALID_CONFIG');
  const data: unknown = doc.toJS({maxAliasCount: 40});
  if (!mapping(data)) throw new ClientError('自定义覆写与配置必须是 YAML 映射', 'INVALID_CONFIG');
  return {doc, data};
}

export function overlayContent(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > CLIENT_LIMITS.documentUnits) throw new ClientError(`自定义覆写需要不超过 ${CLIENT_LIMITS.documentUnits / (1024 * 1024)}MiB 的 YAML`, 'INVALID_CONFIG');
  if (!value.trim() || !value.replace(/^\s*#.*$/gm, '').trim()) return value.trim() ? value : undefined;
  yamlMap(value);
  return value;
}

// 静态列表只读取节点、分组与 provider。运行配置由原生合成器一次性生成。
export function previewOverlay(base: Mapping, text: string | undefined, mergeKeys = false): Mapping {
  if (!text?.trim() || !text.replace(/^\s*#.*$/gm, '').trim()) return base;
  return applyOverlay(base, yamlMap(text, mergeKeys).data);
}

export function applyOverlay(source: Mapping, patch: Mapping): Mapping {
  const out: Mapping = Object.assign(Object.create(null), source);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mapping(value) ? applyOverlay(mapping(out[key]) ? out[key] : {}, value) : value;
  }
  return out;
}

interface Change {path: string[]; value: unknown; removed: boolean}
function changesBetween(before: Mapping, after: Mapping): Change[] {
  const changes: Change[] = [];
  function visit(old: Mapping, next: Mapping, path: string[]) {
    for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
      const a = old[key], b = next[key], child = [...path, key];
      if (own(old,key) && own(next,key) && mapping(a) && mapping(b)) visit(a,b,child);
      else if (!own(next,key) || !own(old,key) || JSON.stringify(a) !== JSON.stringify(b)) changes.push({path:child,value:b,removed:!own(next,key)});
    }
  }
  visit(before,after,[]);
  return changes;
}

function applyChanges(text: string, changes: Change[]): string {
  if (!changes.length) return text;
  const doc = yamlMap(text).doc;
  for (const change of changes) {
    if (change.removed) doc.deleteIn(change.path);
    else doc.setIn(change.path, doc.createNode(change.value));
  }
  return String(doc);
}

/** 仅将用户在最终文档中改动的字段写回来源。系统补入的路径和默认端口等未改动的值不写回原始订阅。
 * 若该字段原本由系统或自定义覆写提供，残余差异应写入该订阅覆写，防止保存后被再次覆盖。 */
export async function editComposedProfile(source: SubscriptionProfile, prior: string, text: string,
  compose: (candidate: SubscriptionProfile) => Promise<string>): Promise<SubscriptionProfile> {
  const changes = changesBetween(yamlMap(prior).data, yamlMap(text).data);
  const base = {...source, config:applyChanges(source.config, changes)};
  if (!changes.length) return base;
  const effective = yamlMap(await compose(base)).data;
  const residual = changes.filter(({path,value,removed}) => {
    let at: unknown = effective;
    for (const key of path) {
      if (!mapping(at) || !own(at,key)) return !removed;
      at=at[key];
    }
    return removed || JSON.stringify(at) !== JSON.stringify(value);
  });
  if (!residual.length) return base;
  const custom = source.customOverride?.trim() && source.customOverride.replace(/^\s*#.*$/gm,'').trim() ? source.customOverride : '{}';
  // 映射成员用显式 null 清除继承值；列表是 Mihomo 的有序配置，按整组覆盖。
  return {...base, customOverride:applyChanges(custom,residual.map(change => change.removed ? {...change, value:null, removed:false} : change))};
}

