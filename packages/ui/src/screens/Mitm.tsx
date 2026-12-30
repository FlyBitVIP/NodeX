import React, {useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Clipboard, Platform, StyleSheet, View} from 'react-native';
import type {MitmCertificate, MitmRecord, MitmStatus} from '@nodex/contracts';
import {useUiActions} from '../context';
import {date} from '../model';
import {Button, ButtonGroup, Card, Empty, Field, IconButton, Label, Row, Toggle} from '../primitives';
import {SettingSectionTitle} from './SettingsLayout';

const pageSize = 20;

const settingsTabs = [{value: 'settings', label: '调试设置'}, {value: 'records', label: '请求记录'}];

const trustInstructions: Record<string, string> = {
  android: '先导出 CA 证书文件，再到系统设置的「安全」中找到「安装证书 → CA 证书」。客户端需支持本机 HTTP 代理并信任用户安装的 CA。',
  ios: '导出证书配置描述文件，通过支持安装描述文件的方式打开，例如在「邮件」中打开附件。到「设置 → 通用 → VPN 与设备管理」安装，再在「设置 → 通用 → 关于本机 → 证书信任设置」打开完全信任。',
  macos: '需要使用系统钥匙串时，从 Finder 打开导出的证书，导入「钥匙串访问」中的登录钥匙串，在证书的信任选项中设置。',
  linux: '将导出的 PEM 证书选为调试工具的自定义 CA。浏览器的证书设置因发行版、浏览器和安装方式而异，可在单独的调试配置中导入。',
  windows: '需要使用 Windows 证书库时，从资源管理器打开导出的证书，导入当前用户的「受信任的根证书颁发机构」。',
};

function message(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function TrustHelp() {
  const {desktopPlatform} = useUiActions();
  const [expanded, setExpanded] = useState(false);
  const platform = desktopPlatform ?? Platform.OS;
  const instructions = trustInstructions[platform] ?? '';
  return <View style={{gap: 8, alignItems: 'flex-start'}}>
    <Button title={expanded ? '收起证书信任说明' : '查看证书信任说明'} secondary compact onPress={() => setExpanded(value => !value)} />
    {expanded && <Label size={12} muted>请优先让调试工具单独信任此证书，并核对 SHA-256 指纹。{instructions} 调试结束后可移除这份信任。</Label>}
  </View>;
}

function RequestRecords({enabled}: {enabled: boolean}) {
  const {client, colors, notify, confirm} = useUiActions();
  const [rows, setRows] = useState<MitmRecord[]>();
  const [error, setError] = useState<string>();
  const [clearing, setClearing] = useState(false);
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const pages = Math.max(1, Math.ceil((rows?.length ?? 0) / pageSize));
  const current = Math.min(page, pages - 1);

  useEffect(() => {
    const read = client.readMitmRecords;
    if (!read || clearing) return;
    const requested = ++generation.current;
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const result = await read();
        if (generation.current === requested) {
          setRows(result);
          setError(undefined);
        }
      } catch (failure) {
        if (generation.current === requested) setError(message(failure, '无法读取 MitM 请求记录'));
      } finally {busy = false;}
    };
    void load();
    const timer = enabled && current === 0 ? setInterval(() => {void load();}, 2500) : undefined;
    return () => {
      generation.current++;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [client, enabled, current, refresh, clearing]);

  const clear = () => {
    const action = client.clearMitmRecords;
    if (!action || clearing) return;
    confirm('清空请求记录', '清空当前 MitM 调试记录？', () => {
      ++generation.current;
      setClearing(true);
      void action().then(() => {
        setRows([]);
        setPage(0);
        setError(undefined);
      }).catch(failure => notify(message(failure, '无法清空 MitM 请求记录'), 'error'))
        .finally(() => {setClearing(false); setRefresh(value => value + 1);});
    });
  };

  return <Card>
    <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      <SettingSectionTitle icon="logs" title="HTTPS 请求记录" />
      <Row>
        <IconButton icon="refresh" label="刷新请求记录" disabled={clearing} onPress={() => setRefresh(value => value + 1)} />
        <IconButton icon="trash" label="清空请求记录" disabled={!rows?.length || !client.clearMitmRecords} busy={clearing} onPress={clear} />
      </Row>
    </Row>
    {error ? <Empty title={error} action={<Button title="重试" secondary compact onPress={() => setRefresh(value => value + 1)} />} />
      : !rows ? <ActivityIndicator accessibilityLabel="正在读取 MitM 请求记录" color={colors.accent} />
        : rows.length === 0 ? <Empty title="暂无调试请求" message="通过本机代理访问已添加的域名后，请求会显示在这里。" />
          : <>
            {rows.slice(current * pageSize, (current + 1) * pageSize).map(record => (
              <Row key={record.id} style={{minHeight: 52, paddingVertical: 7, borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth}}>
                <View style={{flex: 1, minWidth: 0}}>
                  <Label weight="600" lines={1}>{record.method}  {record.host}</Label>
                  <Label size={11} muted>{date(record.time)}</Label>
                </View>
                <View style={{alignItems: 'flex-end'}}>
                  <Label size={12} style={{color: record.status >= 400 || record.status === 0 ? colors.negative : colors.positive}}>{record.status || '连接失败'}</Label>
                  <Label size={11} muted>{record.durationMs} ms</Label>
                </View>
              </Row>
            ))}
            {pages > 1 && <Row style={{justifyContent: 'flex-end'}}>
              <Button title="上一页" compact secondary disabled={current === 0} onPress={() => setPage(current - 1)} />
              <Label size={12} muted>{current + 1} / {pages}</Label>
              <Button title="下一页" compact secondary disabled={current === pages - 1} onPress={() => setPage(current + 1)} />
            </Row>}
          </>}
  </Card>;
}

export function MitmScreen() {
  const {client, colors, desktopPlatform, confirm, notify} = useUiActions();
  const mobile = Platform.OS === 'android' || Platform.OS === 'ios';
  const [status, setStatus] = useState<MitmStatus>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState('settings');
  const [host, setHost] = useState('');
  const [hostError, setHostError] = useState<string>();
  const [busy, setBusy] = useState<'toggle' | 'hosts' | 'certificate' | 'export'>();
  const actionInProgress = useRef(false);
  const [copied, setCopied] = useState<string>();

  useEffect(() => {
    const read = client.readMitm;
    if (!read) return;
    let active = true;
    setError(undefined);
    void read().then(value => {if (active) setStatus(value);})
      .catch(failure => {if (active) setError(message(failure, '无法读取 MitM 设置'));});
    return () => {active = false;};
  }, [client, revision]);

  async function perform<T>(operation: NonNullable<typeof busy>, request: () => Promise<T>, apply: (value: T) => void) {
    if (actionInProgress.current) return;
    actionInProgress.current = true;
    setBusy(operation);
    setCopied(undefined);
    try {apply(await request());}
    catch (failure) {notify(message(failure, 'MitM 操作失败'), 'error');}
    finally {actionInProgress.current = false; setBusy(undefined);}
  }

  const copy = async (value: string, key: string) => {
    try {
      if (desktopPlatform === 'linux') {
        if (!client.copyText) throw new Error('未连接 Linux 剪贴板');
        await client.copyText(value);
      } else Clipboard.setString(value);
      setCopied(key);
    } catch {notify('无法写入剪贴板', 'error');}
  };

  const changeHosts = (next: string[], after?: () => void) => {
    const configure = client.configureMitm;
    if (!configure) return;
    void perform('hosts', () => configure(next), value => {setStatus(value); after?.();});
  };

  const addHost = () => {
    if (!status || status.enabled || !host.trim()) return;
    const [domain, port, ...extra] = host.trim().toLowerCase().split(':');
    const name = domain.replace(/\.$/, '');
    const validDomain = name.length <= 253
      && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)
      && !/^\d+(?:\.\d+)+$/.test(name);
    const validPort = port === undefined || (/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535);
    if ((!validDomain && name !== 'localhost') || !validPort || extra.length) {
      setHostError('请输入完整域名或 localhost，可附加 1～65535 的端口。');
      return;
    }
    const entry = port && Number(port) !== 443 ? `${name}:${Number(port)}` : name;
    if (status.hosts.includes(entry)) {
      setHostError('该域名已在列表中。');
      return;
    }
    changeHosts([...status.hosts, entry], () => {setHost(''); setHostError(undefined);});
  };

  const certificate = (action: 'create' | 'renew' | 'path' | 'pem') => {
    const read = client.readMitmCertificate;
    if (!read) return;
    const apply = () => {
      void perform('certificate', () => read(action === 'renew'), (value: MitmCertificate) => {
        const {fingerprint, notAfter} = value;
        setStatus(previous => previous && {...previous, certificate: {fingerprint, notAfter}});
        if (action === 'path') copy(value.path, 'certificatePath');
        if (action === 'pem') copy(value.pem, 'certificate');
      });
    };
    if (action === 'renew') {
      confirm('更换调试证书', '更换后，请从证书库移除旧证书并手动导入新证书。', apply);
    } else apply();
  };

  if (!client.readMitm || status?.supported === false) {
    return <Card><Empty title="当前平台暂未提供 MitM" /></Card>;
  }
  if (error) return <Card><Empty title={error} action={<Button title="重试" compact secondary onPress={() => setRevision(value => value + 1)} />} /></Card>;
  if (!status) return <Card><ActivityIndicator accessibilityLabel="正在读取 MitM 设置" color={colors.accent} /></Card>;

  const toggle = (enabled: boolean) => {
    const setEnabled = client.setMitmEnabled;
    if (setEnabled) void perform('toggle', () => setEnabled(enabled), setStatus);
  };

  const exportCertificate = client.exportMitmCertificate;
  const {proxyAddress, proxyUser, proxyPassword} = status;
  const validCertificate = status.certificate !== undefined && Date.parse(status.certificate.notAfter) > Date.now();
  const canEnable = status.hosts.length > 0 && validCertificate;
  return <View style={{width: '100%', maxWidth: 920, alignSelf: 'center', gap: 14}}>
    <ButtonGroup options={settingsTabs} value={tab} onChange={setTab} style={{alignSelf: 'flex-start'}} />
    {tab === 'records' ? <RequestRecords enabled={status.enabled} /> : <>
      <Card>
        <Toggle title="本机 HTTPS 调试" icon="shield" value={status.enabled} enabled={Boolean(client.setMitmEnabled) && (!busy || busy === 'toggle') && (status.enabled || canEnable)}
          busy={busy === 'toggle'} onChange={enabled => {if (!busy) toggle(enabled);}} hideSubtitle />
        {status.enabled ? <>
          <Row style={{flexWrap: 'wrap', gap: 8}}>
            <Label weight="600">HTTP 代理 {proxyAddress}</Label>
            {proxyAddress && <Button title={copied === 'address' ? '已复制地址' : '复制代理地址'} compact secondary onPress={() => copy(proxyAddress, 'address')} />}
          </Row>
          <Row style={{flexWrap: 'wrap', gap: 8}}>
            {proxyUser && <Label size={12}>用户名 {proxyUser}</Label>}
            {proxyPassword && <Button title={copied === 'password' ? '已复制密码' : '复制代理密码'} compact secondary
              onPress={() => copy(proxyPassword, 'password')} />}
          </Row>
          <Label size={12} muted>在待调试的工具中手动配置此代理，并使用调试证书。代理凭据会在每次开启时更新。</Label>
          {Platform.OS === 'ios' && <Label size={12} muted>请保持 Nodex 在前台。iOS 将应用挂起后，调试代理会暂停。</Label>}
        </> : <Label size={12} muted>{canEnable ? '已准备好。开启后可在调试工具中手动配置本机代理。' :
          status.certificate && !validCertificate ? '调试证书已过期，请更换证书。' : '添加调试域名并生成证书后，即可开启调试。'}</Label>}
      </Card>
      <Card>
        <SettingSectionTitle icon="globe" title="调试域名" />
        <Label size={12} muted>{status.enabled ? '关闭调试后可编辑域名。' : '每项精确匹配一个域名，可附加端口，默认 443。'}</Label>
        <Row style={{alignItems: 'flex-start'}}>
          <View style={{flex: 1, minWidth: 0}}>
            <Field accessibilityLabel="调试域名" placeholder="api.example.test" value={host} maxLength={259}
              editable={!status.enabled && !busy && Boolean(client.configureMitm)} onChangeText={value => {setHost(value); setHostError(undefined);}}
              enterKeyHint="done" onSubmitEditing={addHost} />
          </View>
          <Button title="添加" compact disabled={status.enabled || !host.trim() || Boolean(busy) || !client.configureMitm} onPress={addHost} />
        </Row>
        {hostError && <Label size={12} style={{color: colors.negative}}>{hostError}</Label>}
        {status.hosts.map(name => <Row key={name} style={{borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth, justifyContent: 'space-between'}}>
          <Label style={{flex: 1}}>{name}</Label>
          <IconButton icon="trash" label={`移除 ${name}`} disabled={status.enabled || Boolean(busy) || !client.configureMitm}
            onPress={() => changeHosts(status.hosts.filter(value => value !== name))} />
        </Row>)}
      </Card>
      <Card>
        <SettingSectionTitle icon="file" title="调试证书" />
        {status.certificate ? <>
          <Label size={12} muted>有效期至 {date(status.certificate.notAfter)}</Label>
          <Label size={12} muted>SHA-256 指纹</Label>
          <Label size={12} weight="600">{status.certificate.fingerprint}</Label>
          <Row style={{flexWrap: 'wrap'}}>
            {mobile ? <Button title={copied === 'export' ? '已导出证书' : '导出证书'} compact secondary
              disabled={Boolean(busy) || !exportCertificate} busy={busy === 'export'} onPress={() => {
                if (exportCertificate) void perform('export', exportCertificate, exported => {if (exported) setCopied('export');});
              }} />
              : <Button title={copied === 'certificatePath' ? '已复制证书路径' : '复制证书路径'} compact secondary
                disabled={Boolean(busy) || !client.readMitmCertificate} onPress={() => certificate('path')} />}
            <Button title={copied === 'certificate' ? '已复制证书' : '复制证书内容'} compact secondary disabled={Boolean(busy) || !client.readMitmCertificate}
              onPress={() => certificate('pem')} />
            <Button title={copied === 'fingerprint' ? '已复制指纹' : '复制指纹'} compact secondary
              onPress={() => copy(status.certificate?.fingerprint ?? '', 'fingerprint')} />
            <Button title="更换证书" compact secondary danger disabled={status.enabled || Boolean(busy) || !client.readMitmCertificate} onPress={() => certificate('renew')} />
          </Row>
          <TrustHelp />
        </> : <View style={{alignSelf: 'flex-start'}}>
          <Button title="生成证书" compact busy={busy === 'certificate'} disabled={Boolean(busy) || !client.readMitmCertificate} onPress={() => certificate('create')} />
        </View>}
      </Card>
    </>}
  </View>;
}
