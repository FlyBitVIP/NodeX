import React, {useState} from 'react';
import {Platform, StyleSheet, View} from 'react-native';
import {useUiActions, useVisualUi, type Page} from '../context';
import {Icon, type IconName} from '../icons';
import {Card, Interactive, Label, Row} from '../primitives';

export function SettingSectionTitle({icon, title}: {icon: IconName; title: string}) {
  const {colors} = useVisualUi();
  return <Row style={{gap: 9}}>
    <Icon name={icon} size={18} color={colors.accentText} />
    <Label size={15} weight="600">{title}</Label>
  </Row>;
}

const GROUPS = [
  {name: '偏好设置', items: [
    ['general', '常规', '监听端口、订阅与测速', 'general'],
    ['appearance', '外观', '明暗模式、主题色与背景', 'palette'],
    ['appAccess', '应用访问控制', '选择通过 VPN 的应用', 'shield'],
  ]},
  {name: '网络与配置', items: [
    ['advanced', '覆写', '网络、DNS 与虚拟网卡', 'advanced'],
    ['resources', '资源', '代理、规则与地理数据', 'resources'],
    ['dns', 'DNS 查询', '域名解析与查询记录', 'dns'],
    ['routing', '规则', '规则、规则集和节点组', 'ruleMode'],
    ['mitm', 'MitM', 'HTTPS 检查、证书和域名范围', 'shield'],
    ['connections', '连接', '查看和关闭客户端连接', 'activity'],
  ]},
  {name: '应用', items: [
    ['configBackup', '导入与导出', '备份或恢复设置和订阅', 'file'],
    ['logs', '日志', '查看和筛选内核日志', 'logs'],
    ['statistics', '统计', '查看订阅每日上传与下载', 'outbound'],
    ['update', '在线更新', '检查并安装新版本', 'update'],
    ['about', '关于 Nodex', '版本与开源许可', 'brand'],
  ]},
] as const;

function SettingLink({page, title, detail, icon, first}: {page: Page; title: string; detail: string; icon: IconName; first: boolean}) {
  const {colors, navigate} = useUiActions();
  const [hover, setHover] = useState(false);
  return <Interactive accessibilityRole="button" accessibilityLabel={title} onPress={() => navigate(page)}
    onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
    style={({pressed}) => ({minHeight: 64, paddingHorizontal: 12, paddingVertical: 9, flexDirection: 'row',
      alignItems: 'center', gap: 11, borderRadius: 10, backgroundColor: pressed || hover ? colors.raised : colors.card})}>
    <View style={{width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: hover ? colors.card : colors.raised}}>
      <Icon name={icon} size={19} color={colors.accentText} />
    </View>
    {!first && <View pointerEvents="none" style={{position: 'absolute', top: 0, left: 57, right: 12, height: StyleSheet.hairlineWidth, backgroundColor: colors.divider}} />}
    <View style={{flex: 1, minWidth: 0, gap: 2}}><Label size={14} weight="600">{title}</Label><Label size={12} muted>{detail}</Label></View>
    <Icon name="chevron" size={15} color={colors.muted} />
  </Interactive>;
}

export function SettingsScreen() {
  const {desktop, desktopPlatform, contentWidth} = useUiActions();
  const columns = desktop && contentWidth >= 820;
  const android = !desktop && Platform.OS === 'android';
  // Linux 使用 Web 渲染器，更新能力按桌面宿主平台判断。
  const supportsUpdates = ['windows', 'macos', 'linux', 'android', 'ios'].includes(desktopPlatform ?? Platform.OS);
  return <View style={{width: '100%', maxWidth: 1160, alignSelf: 'center', gap: 16}}>
    {desktop && <Label size={24} weight="700">设置</Label>}
    <View style={{flexDirection: columns ? 'row' : 'column', gap: 14, alignItems: columns ? 'flex-start' : 'stretch'}}>
      {GROUPS.map(group => <View key={group.name} style={{flex: columns ? 1 : undefined, minWidth: 0, gap: 7}}>
        <Label size={12} weight="600" muted style={{marginLeft: 6}}>{group.name}</Label>
        <Card style={{gap: 0, padding: 4, borderRadius: 15}}>{group.items.filter(([page]) =>
          (page !== 'update' || supportsUpdates) &&
          (page === 'appAccess' ? android : !desktop || (page !== 'logs' && page !== 'connections' && page !== 'statistics' && page !== 'routing'))).map(([page, title, detail, icon], index) =>
          <SettingLink key={page} page={page} title={title} detail={detail} icon={icon} first={!index} />)}</Card>
      </View>)}
    </View>
  </View>;
}
