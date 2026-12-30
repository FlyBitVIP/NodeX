import {record} from './native';
import {providerProxyDialer} from './proxy-chains';

type Mapping = Record<string, unknown>;
type NodeRow = Mapping & {name: string; type: string};
type Match = (name: string) => boolean;
const runtimeTypes = new Map([['ss', 'shadowsocks'], ['ssr', 'shadowsocksr'], ['gost-relay', 'gostrelay']]);

// 停核预览不能在界面线程直接执行任意 regexp2 表达式。仅转换常用子集，避开
// 回溯风险高的量化分组、反向引用等。遇到无法等价执行的过滤器时保留候选，由运行内核裁决。
function matcher(source: string): Match | undefined {
  if (source.length > 8192) return;
  // 本地链式配置会用完全匹配的否定前瞻保护辅助节点。单独执行这个区分大小写的前缀，
  // 避免后面的 (?i) 连同前缀一起变为不区分大小写。
  const prefix = source.match(/^\\A\(\?!\(\?:((?:\\.|[^()\\])*)\)\\z\)/);
  if (prefix) {
    const rest = source.slice(prefix[0].length);
    if (!rest || (rest.startsWith('[\\s\\S]*?(?:') && rest.endsWith(')'))) {
      const blocked = matcher('\\A(?:' + prefix[1] + ')\\z');
      const include = rest ? matcher(rest.slice('[\\s\\S]*?(?:'.length, -1)) : undefined;
      if (blocked && (!rest || include)) return name => !blocked(name) && (!include || include(name));
      return;
    }
  }
  let flags = '';
  const modifiers = source.match(/^\(\?([ims]+)\)/);
  if (modifiers) {
    flags = modifiers[1];
    source = source.slice(modifiers[0].length);
  }
  const syntax = source.replace(/\\[^1-9]|\[(?:\\.|[^\]\\])*\]/g, '_');
  if (/\\[1-9]|\)[*+?{]|\(\?<|\{\d{4}/.test(syntax)) return;
  // 连续的重叠分支即使没有显式量词也能产生指数回溯，例如 (a|aa)(a|aa)…b。
  if ((syntax.match(/\([^()]*\|[^()]*\)/g)?.length ?? 0) > 2) return;
  // 即使没有量化分组，a*a*a*b 等串联量词仍会在长名称上触发大量回溯。
  // 形如 ^(?!.*黑名单).*地区 的表达式含两个独立搜索范围，可安全预览。
  const repeats = syntax.match(/[*+{]|\?(?![:!=])/g)?.length ?? 0;
  if (repeats > 1 && !(repeats === 2 && /^\^\(\?[=!][.]\*[^*+{]*\)/.test(syntax))) return;
  try {
    const regex = new RegExp(source.replace(/\\(\\|A|z)/g, (all, code) => code === 'A' ? '^' : code === 'z' ? '$' : all), flags);
    return name => name.length <= 1024 && regex.test(name);
  } catch {return;}
}

function patterns(value: unknown): Match[] {
  if (typeof value !== 'string' || !value || value.length > 16384) return [];
  const parts = value.split('\x60');
  if (parts.length > 64) return [];
  const result: Match[] = [];
  for (const part of parts) {
    const test = matcher(part);
    if (!test) return [];
    result.push(test);
  }
  return result;
}

function filters(mapping: Mapping) {
  const include = patterns(mapping.filter);
  const exclude = patterns(mapping['exclude-filter']);
  const types = new Set(typeof mapping['exclude-type'] === 'string' ? mapping['exclude-type'].toLowerCase().split('|') : []);
  return {include, excluded: (name: string, type: string) => types.has(type.toLowerCase()) || exclude.some(test => test(name))};
}

// 多个 filter 用反引号分隔。每段内保留订阅顺序，重复匹配只出现一次。
function ordered<T>(items: T[], tests: Match[], name: (item: T) => string, keepRest = false): T[] {
  if (!tests.length) return items;
  const seen = new Set<string>(), result: T[] = [];
  for (const test of tests) for (const item of items) {
    const key = name(item);
    if (!seen.has(key) && test(key)) {seen.add(key); result.push(item);}
  }
  if (keepRest) for (const item of items) if (!seen.has(name(item))) result.push(item);
  return result;
}

/** 代理集合先按原始名称与 YAML 协议筛选，再给匹配的名称添加前后缀。 */
export function providerPreview(provider: Mapping, items: NodeRow[]): NodeRow[] {
  const {include, excluded} = filters(provider);
  const override = record(provider.override);
  const prefix = typeof override['additional-prefix'] === 'string' ? override['additional-prefix'] : '';
  const suffix = typeof override['additional-suffix'] === 'string' ? override['additional-suffix'] : '';
  return ordered(items.filter(node => !excluded(node.name, node.type)), include, node => node.name)
    .map(node => ({...node, name: prefix + node.name + suffix, 'dialer-proxy': providerProxyDialer(provider, node)}));
}

/** Mihomo 的正向过滤仅作用于集合成员，排除条件作用于全部直接成员。 */
export function previewGroupFilter(group: Mapping, explicit: string[], expandable: string[], sources: string[][]) {
  const {include, excluded} = filters(group);
  const expanded = include.length ? expandable.filter(name => include.some(test => test(name))) : expandable;
  const local = [...explicit, ...expanded];
  const all = [...local, ...sources.flatMap(items => ordered(items, include, name => name))];
  const reorder = sources.length + (local.length ? 1 : 0) > 1 && include.length > 1;
  return {
    names: new Set(reorder ? ordered(all, include, name => name, true) : all),
    // 组内的 exclude-type 使用加载后的 AdapterType.String()，和集合里的 YAML type 不同。
    excluded: (name: string, type: string) => excluded(name, runtimeTypes.get(type.toLowerCase()) ?? type),
  };
}
