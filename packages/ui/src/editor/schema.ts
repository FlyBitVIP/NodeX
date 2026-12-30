import {LineCounter, parseDocument} from 'yaml';

export interface ConfigurationIssue {line: number; column: number; path: string; message: string; source: 'yaml' | 'schema';}
interface SchemaError {instancePath: string; keyword: string; message?: string; params: {missingProperty?: string};}
type Validator = ((value: unknown) => boolean) & {errors?: SchemaError[] | null};
let validator: Validator | undefined;

/** 静态生成的社区 Schema 仅做即时提示；不下载配置、不执行插件，最终使用真实内核校验。 */
export function checkConfiguration(content: string): ConfigurationIssue[] {
  const counter = new LineCounter();
  const document = parseDocument(content, {uniqueKeys: true, lineCounter: counter});
  if (document.errors.length) return document.errors.slice(0, 12).map(error => {
    const position = counter.linePos(error.pos[0]);
    return {line: position.line, column: position.col, path: '', message: error.message.split('\n')[0], source: 'yaml' as const};
  });
  let data: unknown;
  try {data = document.toJS({maxAliasCount: 40});}
  catch {return [{line: 1, column: 1, path: '', message: '配置包含过多别名或无法转换的结构', source: 'yaml'}];}
  // 延迟加载，首页和转发不承担大型配置 Schema 的初始化与内存开销。
  validator ??= require('./generated/mihomo-schema.js') as Validator;
  if (validator(data)) return [];
  const result: ConfigurationIssue[] = [];
  const seen = new Set<string>();
  const errors = validator.errors ?? [];
  const specific = errors.filter(error => !['if', 'anyOf', 'oneOf', 'const', 'enum'].includes(error.keyword));
  for (const error of specific.length ? specific : errors) {
    const parts = error.instancePath.split('/').slice(1).map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (error.params.missingProperty) parts.push(error.params.missingProperty);
    const key = `${parts.join('/')}|${error.keyword}|${error.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let node: unknown;
    const path = parts.map(part => /^(0|[1-9]\d*)$/.test(part) ? Number(part) : part);
    for (let length = path.length; length >= 0 && !node; length--) node = document.getIn(path.slice(0, length), true);
    const range = (node as {range?: [number, number, number]} | undefined)?.range;
    const position = counter.linePos(range?.[0] ?? 0);
    result.push({line: position.line, column: position.col, path: parts.join('.'), message: error.message || '配置不符合 Schema 类型要求', source: 'schema'});
    if (result.length >= 12) break;
  }
  return result;
}

export const CONFIGURATION_SCHEMA_SOURCE = '社区 Schema 1.19.33（官方面板同款）；实际内核校验为准';
