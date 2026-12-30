import React from 'react';
import {View} from 'react-native';
import {dnsPolicyRows, dnsPolicyText, type DnsPolicyRow} from '../dns-settings';
import {GEO_RESOURCE_DEFAULTS, NTP_DEFAULTS, readOverrideMap, setOverrideItem, writeOverrideMap} from '../structured-overrides';
import {Button, ButtonGroup, Card, IconButton, Label, Row} from '../primitives';
import {FieldLabel} from '../Tooltip';
import {SettingInput as Field} from './SettingInput';
import {TextRows, useVisualValue} from './DnsSettings';

function BooleanValue({title, description, value, change}: {title: string; description: string; value: unknown; change: (value: boolean | undefined) => void}) {
  return <View style={{gap: 8}}><FieldLabel title={title} description={description} /><ButtonGroup options={[{value: '', label: '不覆写'}, {value: 'true', label: '开启'}, {value: 'false', label: '关闭'}]} value={typeof value === 'boolean' ? String(value) : ''} onChange={next => change(next ? next === 'true' : undefined)} /></View>;
}
function TextValue({title, description, value, change, number = false, fallback}: {title: string; description: string; value: unknown; change: (value: unknown) => void; number?: boolean; fallback?: string | number}) {
  return <View style={{gap: 6}}><FieldLabel title={title} description={description} />
    <Field accessibilityLabel={title} placeholder={fallback === undefined ? '不覆写' : String(fallback)} keyboardType={number ? 'number-pad' : 'default'}
      value={value == null ? '' : String(value)} onChangeText={text => {
        const input = text.trim();
        if (!input) {change(undefined); return;}
        change(number && /^\d+$/.test(input) ? Number(input) : input);
      }} />
  </View>;
}
function ListValue({title, description, value, change}: {title: string; description: string; value: unknown; change: (value: unknown) => void}) {
  return <TextRows title={title} description={description} value={Array.isArray(value) ? value.join('\n') : ''} change={text => change(text ? text.split(/\r?\n/) : undefined)} />;
}

function HostRows({value, change}: {value: string; change: (value: string) => void}) {
  const form = useVisualValue(value, dnsPolicyRows, dnsPolicyText, change);
  const rows = form.data ?? [];
  const edit = (position: number, item: DnsPolicyRow) => form.edit(rows.map((row, index) => index === position ? item : row));
  return <View style={{gap: 10}}>{form.error ? <><Label size={12} muted>原内容已保留，暂不能逐行读取。</Label><Button title="清空此项" secondary compact onPress={() => change('')} /></> : <>
    {rows.map((row, index) => <Card key={index} style={{padding: 12, gap: 8}}><Row style={{gap: 6}}><View style={{flex: 1}}><Field accessibilityLabel={`Hosts 域名 ${index + 1}`} value={row.domain} placeholder="域名，例如 example.com" onChangeText={domain => edit(index, {...row, domain})} /></View><IconButton icon="trash" label={`删除 Hosts ${index + 1}`} onPress={() => form.edit(rows.filter((_, position) => position !== index))} /></Row>
      <TextRows title="地址或域名" description="可填写 IPv4、IPv6 或另一个域名。多行将保存为数组；原有单值未改时保持原结构。" value={row.servers.join('\n')} change={text => edit(index, {...row, servers: text.split(/\r?\n/)})} />
    </Card>)}
    <Row style={{flexWrap: 'wrap'}}><Button title="添加 Hosts" secondary compact onPress={() => form.edit([...rows, {domain: '', servers: ['']}])} />{!!value && <Button title="清空此项覆写" secondary compact onPress={() => change('')} />}</Row>
  </>}</View>;
}

/** 复杂覆写按字段编辑；整个映射保留，只有用户修改或清空的项才变化。 */
export function StructuredOverride({name, value, change, defaults}: {name: string; value: string; change: (value: string) => void; defaults?: Record<string, string>}) {
  if (name === 'hosts') return <HostRows value={value} change={change} />;
  return <MapEditor name={name} value={value} change={change} defaults={defaults ?? GEO_RESOURCE_DEFAULTS} />;
}
function MapEditor({name, value, change, defaults}: {name: string; value: string; change: (value: string) => void; defaults?: Record<string, string>}) {
  const form = useVisualValue(value, readOverrideMap, writeOverrideMap, change);
  const data = form.data ?? {};
  const edit = (key: string, value: unknown) => form.edit(setOverrideItem(data, key, value));
  const bool = (key: string, title: string, description: string) => <BooleanValue key={key} title={title} description={description} value={data[key]} change={value => edit(key, value)} />;
  const text = (key: string, title: string, description: string, number = false, fallback?: string | number) => <TextValue key={key} title={title} description={description} value={data[key]} change={value => edit(key, value)} number={number} fallback={fallback} />;
  const list = (key: string, title: string, description: string) => <ListValue key={key} title={title} description={description} value={data[key]} change={value => edit(key, value)} />;
  if (form.error) return <View style={{gap: 8}}><Label size={12} muted>原内容已保留，暂不能逐项读取。</Label><Button title="清空此项" secondary compact onPress={() => change('')} /></View>;
  return <View style={{gap: 16}}>
    {name === 'geox-url' && <>
      {(['geoip', 'mmdb', 'asn', 'geosite'] as const).map(key => <View key={key} style={{gap: 6}}><FieldLabel title={({geoip: 'GeoIP', mmdb: 'MMDB', asn: 'ASN', geosite: 'GeoSite'})[key]} description={`完整 HTTP/HTTPS 下载地址。留空使用订阅或内核默认地址；点击“默认”填入本版本内核默认值：${defaults?.[key] ?? ''}`} /><Row style={{gap: 6}}><View style={{flex: 1, minWidth: 0}}><Field accessibilityLabel={`${key} 资源地址`} placeholder={defaults?.[key]} value={typeof data[key] === 'string' ? data[key] : ''} onChangeText={value => edit(key, value || undefined)} /></View><Button title="默认" secondary compact onPress={() => edit(key, defaults?.[key])} /></Row></View>)}
    </>}
    {name === 'experimental' && <>
      {list('fingerprints', '实验指纹', '逐行填写当前内核支持的实验指纹。与全局客户端 TLS 指纹是不同字段；不确定时不覆写。')}
      {bool('quic-go-disable-gso', '禁用 QUIC GSO', '禁用 QUIC 的 UDP 分段卸载，适合排查某些网卡或网络栈兼容性。通常保留默认。')}
      {bool('quic-go-disable-ecn', '禁用 QUIC ECN', '禁用 QUIC 的显式拥塞通知，适合排查部分网络设备兼容性，不代表关闭拥塞控制。')}
      {bool('dialer-ip4p-convert', 'IP4P 地址转换', '控制内核支持的 IP4P 地址转换。只影响相应地址格式，不会为普通节点自动转换协议。')}
    </>}
    {name === 'ntp' && <>
      {bool('enable', '启用 NTP', '启用内核时间同步。留空的服务器、端口和同步间隔使用内核默认值。')}
      {text('server', 'NTP 服务器', '填写 NTP 服务器域名或 IP。', false, NTP_DEFAULTS.server)}
      {text('port', 'NTP 端口', '端口范围为 1～65535。', true, NTP_DEFAULTS.port)}
      {text('interval', '同步间隔（分钟）', '自定义间隔范围为 1～10080 分钟。', true, NTP_DEFAULTS.interval)}
      {text('dialer-proxy', 'NTP 出口', '可指定实际存在的代理或 DIRECT。默认直接访问服务器。', false, 'DIRECT')}
      <Label size={11} muted>不修改系统时间。</Label>
    </>}
    {name === 'sniffer' && <>
      {bool('enable', '启用域名嗅探', '从受支持连接的首包识别域名，辅助路由匹配；不能解密 HTTPS 正文。')}
      {bool('override-destination', '覆盖目标地址', '允许使用嗅探得到的域名覆盖连接目标。可能影响依赖原 IP 的连接，按实际需要开启。')}
      {bool('force-dns-mapping', '强制 DNS 映射嗅探', '对 DNS 映射得到的连接也执行域名嗅探。实际行为由当前内核与连接类型决定。')}
      {bool('parse-pure-ip', '嗅探纯 IP 连接', '尝试对纯 IP 目标识别域名，不保证所有协议都能得到域名。')}
      {list('sniffing', '嗅探协议', '逐行填写 http、tls 或 quic。分协议端口还可在下方设置。')}
      {list('force-domain', '强制嗅探域名', '逐行填写内核支持的域名匹配项。')}
      {list('skip-domain', '跳过嗅探域名', '逐行填写无需嗅探的域名匹配项。')}
      {list('skip-src-address', '跳过来源网段', '逐行填写 IPv4/IPv6 CIDR，匹配来源时跳过嗅探。')}
      {list('skip-dst-address', '跳过目标网段', '逐行填写 IPv4/IPv6 CIDR，匹配目标时跳过嗅探。')}
      {list('port-whitelist', '嗅探端口', '逐行填写端口或升序范围，例如 443 或 8080-8880。')}
      {(['HTTP', 'TLS', 'QUIC'] as const).map(protocol => {
        const sniff = data.sniff && typeof data.sniff === 'object' && !Array.isArray(data.sniff) ? data.sniff as Record<string, unknown> : {};
        const options = sniff[protocol] && typeof sniff[protocol] === 'object' && !Array.isArray(sniff[protocol]) ? sniff[protocol] as Record<string, unknown> : {};
        const update = (key: string, value: unknown) => {const next = setOverrideItem(options, key, value); const protocols = setOverrideItem(sniff, protocol, Object.keys(next).length ? next : undefined); edit('sniff', Object.keys(protocols).length ? protocols : undefined);};
        return <Card key={protocol} style={{padding: 12}}><Label weight="500">{protocol}</Label><ListValue title="端口" description="逐行填写 1～65535 的端口或升序范围。留空不添加该协议端口覆写。" value={options.ports} change={value => update('ports', value)} />
          <BooleanValue title="覆盖目标地址" description="仅为此协议设置是否使用嗅探域名覆盖目标，不修改其他协议。" value={options['override-destination']} change={value => update('override-destination', value)} /></Card>;
      })}
    </>}
    {!!value && <View style={{alignSelf: 'flex-start'}}><Button title="清空此项覆写" secondary compact onPress={() => change('')} /></View>}
  </View>;
}
