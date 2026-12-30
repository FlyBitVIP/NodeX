import React, {useEffect, useRef, useState} from 'react';
import {Platform, View} from 'react-native';
import {CLIENT_LIMITS, DNS_INPUT_DEFAULTS, SHARED_DEFAULTS} from '@nodex/contracts';
import {DNS_DESCRIPTIONS, DNS_FIELDS, dnsFallback, dnsFallbackText, dnsPolicyRows, dnsPolicyText, type DnsField, type DnsPolicyRow} from '../dns-settings';
import {useUiActions} from '../context';
import {Button, ButtonGroup, Card, IconButton, Label, Row} from '../primitives';
import {FieldLabel} from '../Tooltip';
import {SettingInput as Field} from './SettingInput';

/** 保留未填完的行草稿；只有外部清空/换值才重新读取，空白新增行不会自行消失。 */
export function useVisualValue<T>(value: string, read: (text: string) => T, write: (data: T) => string, change: (text: string) => void) {
  const {notify} = useUiActions();
  const parse = (text: string) => {try {return {data: read(text), error: undefined};} catch (error) {return {data: undefined, error: error instanceof Error ? error.message : '无法读取已保存的设置。'};}};
  const [local, setLocal] = useState<{data?: T; error?: string}>(() => parse(value));
  const sent = useRef(value);
  useEffect(() => {if (value !== sent.current) {sent.current = value; setLocal(parse(value));}}, [value]);
  useEffect(() => {if (local.error) notify(local.error, 'error');}, [local.error, notify]);
  return {data: local.data, error: local.error, edit: (data: T) => {const next = write(data); sent.current = next; setLocal({data}); change(next);}};
}

function Unreadable({clear}: {clear: () => void}) {
  return <Row style={{flexWrap: 'wrap'}}><Label size={12} muted>原有内容已保留，暂无法逐行编辑。</Label><Button title="清空此项" secondary compact onPress={clear} /></Row>;
}

/** 地址和域名列表逐行维护，无需用户输入 YAML 数组。 */
export function TextRows({title, description, value, change, placeholder = '输入内容'}: {title: string; description: string; value: string; change: (text: string) => void; placeholder?: string}) {
  const rows = useVisualValue(value, text => text ? text.split(/\r?\n/) : [], data => data.join('\n'), change);
  const items = rows.data ?? [];
  return <View style={{gap: 8}}><FieldLabel title={title} description={description} />
    {items.map((item, index) => <Row key={index} style={{gap: 6, alignItems: 'center'}}><View style={{flex: 1, minWidth: 0}}><Field accessibilityLabel={`${title} ${index + 1}`} value={item} placeholder={placeholder} onChangeText={text => rows.edit(items.map((entry, position) => position === index ? text : entry))} /></View>
      <IconButton icon="trash" label={`删除${title}第 ${index + 1} 行`} onPress={() => rows.edit(items.filter((_, position) => position !== index))} /></Row>)}
    <View style={{alignSelf: 'flex-start'}}><Button title={`添加${title}`} secondary compact onPress={() => rows.edit([...items, ''])} /></View>
  </View>;
}

function PolicyRows({field, value, change}: {field: DnsField; value: string; change: (text: string) => void}) {
  const rows = useVisualValue(value, dnsPolicyRows, dnsPolicyText, change);
  const items = rows.data ?? [];
  const edit = (index: number, next: DnsPolicyRow) => rows.edit(items.map((item, position) => position === index ? next : item));
  return <View style={{gap: 10}}><FieldLabel title={field.title} description={DNS_DESCRIPTIONS[field.key]} />
    {rows.error ? <Unreadable clear={() => change('')} /> : <>
      {items.map((item, index) => <Card key={index} style={{padding: 12, gap: 10}}>
        <Row style={{gap: 6}}><View style={{flex: 1, minWidth: 0}}><Field accessibilityLabel={`${field.title}域名 ${index + 1}`} placeholder="域名或策略，例如 +.example.com" value={item.domain} onChangeText={domain => edit(index, {...item, domain})} /></View>
          <IconButton icon="trash" label={`删除${field.title}第 ${index + 1} 项`} onPress={() => rows.edit(items.filter((_, position) => position !== index))} /></Row>
        <TextRows title="DNS 地址" description="该域名或策略使用的一个或多个 DNS 地址。原有单地址在未改动时保留其结构。" value={item.servers.join('\n')} placeholder="例如 https://dns.example/dns-query" change={text => edit(index, {...item, servers: text.split(/\r?\n/)})} />
      </Card>)}
      <View style={{alignSelf: 'flex-start'}}><Button title="添加域名策略" secondary compact onPress={() => rows.edit([...items, {domain: '', servers: ['']}])} /></View>
    </>}
  </View>;
}

function FallbackFilter({value, change}: {value: string; change: (text: string) => void}) {
  const form = useVisualValue(value, dnsFallback, dnsFallbackText, change);
  const item = form.data ?? {};
  const edit = (key: string, value: unknown) => {const next = {...item}; if (value === undefined || value === '') delete next[key]; else next[key] = value; form.edit(next);};
  return <View style={{gap: 12}}><FieldLabel title="备用 DNS 筛选" description={DNS_DESCRIPTIONS['fallback-filter']} />
    {form.error ? <Unreadable clear={() => change('')} /> : <>
      <FieldLabel title="GeoIP 筛选" description="开启按 GeoIP 判断是否采用备用 DNS 结果，国家代码由下一项指定。依赖对应 GeoIP 资源。" />
      <ButtonGroup options={[{value: '', label: '沿用订阅'}, {value: 'true', label: '开启'}, {value: 'false', label: '关闭'}]} value={typeof item.geoip === 'boolean' ? String(item.geoip) : ''} onChange={value => edit('geoip', value ? value === 'true' : undefined)} />
      <FieldLabel title="GeoIP 国家代码" description="GeoIP 筛选使用的国家或地区代码。缺省值为 CN。" /><Field accessibilityLabel="GeoIP 国家代码" placeholder="CN" value={typeof item['geoip-code'] === 'string' ? item['geoip-code'] : ''} onChangeText={text => edit('geoip-code', text.trim())} />
      {([['domain', '域名'], ['geosite', 'GeoSite 分类'], ['ipcidr', 'IP 网段']] as const).map(([key, title]) => <TextRows key={key} title={title} description={key === 'ipcidr' ? '逐行输入 IPv4/IPv6 CIDR，用于备用 DNS 结果筛选，例如 240.0.0.0/4。' : key === 'geosite' ? '逐行输入 GeoSite 分类名称，用于备用 DNS 筛选；对应资源必须存在。' : '逐行输入按备用 DNS 筛选规则处理的域名匹配项。'} value={Array.isArray(item[key]) ? (item[key] as string[]).join('\n') : ''} change={text => edit(key, text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))} />)}
    </>}
  </View>;
}

export function DnsSettingsEditor({form, change}: {form: Record<string, string>; change: (key: string, text: string) => void}) {
  const {desktopPlatform} = useUiActions();
  const localListener = Platform.OS === 'windows' || desktopPlatform === 'linux';
  const render = (field: DnsField) => {
    const value = form[field.key] ?? '';
    const update = (text: string) => change(field.key, text);
    const linuxListener = field.key === 'listen' && desktopPlatform === 'linux';
    const description = linuxListener
      ? '同时监听 TCP 和 UDP。填写 IP:端口，IPv6 使用方括号，端口 0 或留空关闭监听。TUN 的 DNS 劫持规则独立设置。'
      : DNS_DESCRIPTIONS[field.key];
    const placeholder = field.key !== 'listen' ? DNS_INPUT_DEFAULTS[field.key] ?? '留空沿用订阅'
      : linuxListener ? '留空关闭监听' : SHARED_DEFAULTS.windowsDnsListen;
    if (field.kind === 'boolean' || field.kind === 'choice') {
      const options = field.kind === 'boolean' ? ['true', 'false'] : field.options!;
      return <View key={field.key} style={{gap: 8}}><FieldLabel title={field.title} description={DNS_DESCRIPTIONS[field.key]} /><ButtonGroup options={[{value: '', label: '沿用订阅'}, ...options.map(option => ({value: option, label: field.kind === 'boolean' ? option === 'true' ? '开启' : '关闭' : option}))]} value={value} onChange={update} /></View>;
    }
    if (field.kind === 'list') return <TextRows key={field.key} title={field.title} description={DNS_DESCRIPTIONS[field.key]} value={value} change={update} />;
    return <View key={field.key} style={{gap: 6}}><FieldLabel title={field.title} description={description} /><Field accessibilityLabel={field.title} placeholder={placeholder} value={value}
      onChangeText={update} maxLength={CLIENT_LIMITS.settingsSectionUnits} keyboardType={field.kind === 'number' ? 'number-pad' : 'default'} /></View>;
  };
  return <>
    {localListener && <Card><Label weight="600">本机 DNS 服务</Label>{DNS_FIELDS.filter(field => field.key === 'listen').map(render)}</Card>}
    <Card><Label weight="600">DNS 服务器</Label>{DNS_FIELDS.filter(field => field.kind === 'list' && field.key !== 'fake-ip-filter').map(render)}</Card>
    <Card><Label weight="600">DNS 解析选项</Label>{DNS_FIELDS.filter(field => field.kind === 'boolean').map(render)}</Card>
    <Card><Label weight="600">缓存与 Fake IP</Label>{DNS_FIELDS.filter(field => field.key !== 'listen' && (['number', 'choice', 'text'].includes(field.kind) || field.key === 'fake-ip-filter')).map(render)}</Card>
    <Card><Label weight="600">域名策略与筛选</Label>{DNS_FIELDS.filter(field => field.kind === 'map').map(field => field.key === 'fallback-filter'
      ? <FallbackFilter key={field.key} value={form[field.key] ?? ''} change={text => change(field.key, text)} />
      : <PolicyRows key={field.key} field={field} value={form[field.key] ?? ''} change={text => change(field.key, text)} />)}</Card>
  </>;
}
