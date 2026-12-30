import React, {memo, useCallback, useEffect, useId, useRef} from 'react';
import {ActivityIndicator, StyleSheet, View} from 'react-native';
import type {ProxyNode} from '@nodex/contracts';
import {useUiActions} from '../context';
import type {Colors} from '../theme';
import {Icon} from '../icons';
import {NodeName} from '../NodeName';
import {DESKTOP_FONT_OFFSET, nodeDelayDisplay, type NodePageMember} from '../model';
import {Interactive, Label} from '../primitives';

interface NodeCardProps {
  member: NodePageMember; selected: boolean; preview: boolean; desktop: boolean; width: number; colors: Colors;
  selectionPending: boolean;
  delayEnabled: boolean; testing: boolean; compact: boolean;
  select?: (name: string) => void; delay: (name: string) => void; diagnose: (node: ProxyNode) => void;
  chainId?: string; editChain?: (id: string) => void;
  canShowName?: () => boolean;
}

export function nodeCardHeight(desktop: boolean, compact: boolean) {
  if (compact) return desktop ? 38 : 46;
  return desktop ? 88 + desktopNameHeightIncrease : mobileTitleHeight + mobileActionHeight + mobileTopPadding + 3 + 2;
}

// 桌面保留两行名称，手机双列卡片只为标题预留一行。
const desktopNameHeightIncrease = DESKTOP_FONT_OFFSET * 1.5 * 2;
const mobileTitleHeight = 24;
const mobileActionHeight = 44;
const mobileTopPadding = 5;
const protocolFontSize = 12;
const desktopProtocolFontSize = protocolFontSize + DESKTOP_FONT_OFFSET;
export const NODE_NAME_HOVER_DELAY_MS = 220;

const groupTypeLabels: Readonly<Record<string, string>> = {
  Selector: '手动选择', URLTest: '自动测速', Fallback: '故障转移', LoadBalance: '负载均衡', Relay: '中继',
};

// 停核预览使用 YAML 协议名，运行快照使用 Mihomo 的协议名。
const protocolLabels = new Map([
  ['ss', 'Shadowsocks'], ['ssr', 'ShadowsocksR'], ['anytls', 'AnyTLS'], ['socks5', 'Socks5'], ['http', 'HTTP'],
  ['hysteria', 'Hysteria'], ['hysteria2', 'Hysteria2'], ['hy2', 'Hysteria2'],
  ['vmess', 'Vmess'], ['vless', 'Vless'], ['trojan', 'Trojan'], ['wireguard', 'WireGuard'],
  ['tuic', 'Tuic'], ['ssh', 'SSH'], ['direct', 'Direct'],
]);
const protocolLabel = (type: string) => groupTypeLabels[type] ?? protocolLabels.get(type.toLowerCase()) ?? type;

/** 选用、诊断、编辑和测速分别响应；链式节点沿用普通节点的选择与测速。 */
export const NodeCard = memo(function NodeCard({member, selected, selectionPending, preview, desktop, width, colors, delayEnabled, testing, compact, select, delay, diagnose, chainId, editChain, canShowName}: NodeCardProps) {
  const {showTooltip, hideTooltip} = useUiActions();
  const node = member.kind === 'node' ? member : undefined;
  const {name, type, kind} = member;
  const chainDetail = node && (node.dialerProxy || node.dialerProtocol || chainId)
    ? `${node.dialerProtocol ? protocolLabel(node.dialerProtocol) : '入口未知'} -> ${protocolLabel(type)}`
    : undefined;
  const tooltipId = useId();
  const card = useRef<View>(null);
  const hovering = useRef(false);
  const nameTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideName = useCallback(() => {
    if (nameTimer.current !== undefined) {
      clearTimeout(nameTimer.current);
      nameTimer.current = undefined;
    }
    if (!hovering.current) return;
    hovering.current = false;
    hideTooltip(tooltipId);
  }, [hideTooltip, tooltipId]);
  // 虚拟列表卸载卡片时不一定收到鼠标离开事件，需主动收起已打开的提示。
  useEffect(() => hideName, [hideName]);
  const showName = () => {
    const show = () => {
      nameTimer.current = undefined;
      if (canShowName && !canShowName()) return;
      hovering.current = true;
      showTooltip(tooltipId, chainDetail ? `${name}\n${chainDetail}` : name, card.current);
    };
    // 节点随滚动经过光标时，合成器会换命中目标。悬停稍作停留才展示全名。
    if (canShowName) {
      if (nameTimer.current !== undefined) clearTimeout(nameTimer.current);
      nameTimer.current = setTimeout(show, NODE_NAME_HOVER_DELAY_MS);
    } else show();
  };
  const result = node ? nodeDelayDisplay(node) : undefined;
  const label = `${name}${chainDetail ? `，${chainDetail}` : ''}${selected ? selectionPending ? '，已选择，正在应用' : preview ? '，已预选' : node ? '，当前节点' : '，当前出口' : ''}`;
  const borderColor = selected ? colors.accentBorder : colors.border;
  const radius = desktop ? 20 : 16;
  const height = nodeCardHeight(desktop, compact);
  const titleSize = desktop ? 13 : 14;
  const pick = select && (() => select(name));
  const kindIcon = kind !== 'node' && <Icon name={kind === 'group' ? 'nodes' : 'outbound'} size={16} color={colors.muted} />;
  const detail = kind === 'group' ? `策略组 · ${groupTypeLabels[type] ?? type}` : kind === 'builtin' ? `内置出口 · ${type}` : chainDetail ?? type;
  const choiceHint = pick && kind !== 'node' ? `将${kind === 'group' ? '此策略组' : '此内置出口'}设为当前分组的出口` : undefined;
  // 排队和测速期间缓存上次结果，界面显示加载状态，完成后逐个更新。
  const testButton = node && result && <Interactive accessibilityRole="button" accessibilityLabel={`重新测试 ${name} 延迟`} accessibilityHint={testing ? undefined : node.error}
    accessibilityState={{busy: testing, disabled: !delayEnabled}} disabled={!delayEnabled} onPress={() => delay(name)}
    style={{marginLeft: 'auto', flexShrink: 0, height: desktop ? 28 : mobileActionHeight,
      minWidth: desktop || compact ? 48 : 44, maxWidth: desktop || compact ? undefined : 54,
      alignItems: 'flex-end', justifyContent: 'center'}}>
    {testing ? <ActivityIndicator accessibilityLabel={`${name} 测速中`} size="small" color={colors.accent} />
      : <Label size={11} lines={1} style={{color: colors[result.tone]}}>{result.text}</Label>}
  </Interactive>;
  if (compact) return <View ref={card} collapsable={false} onPointerEnter={desktop ? showName : undefined} onPointerLeave={desktop ? hideName : undefined}
    style={{width, height, paddingHorizontal: desktop ? 12 : 9, gap: 4, flexDirection: 'row', alignItems: 'center',
      backgroundColor: colors.card, borderRadius: 11, borderWidth: 1, borderColor}}>
    <Interactive accessibilityRole="button" accessibilityLabel={label} accessibilityHint={node ? '长按诊断节点' : choiceHint}
      accessibilityState={{selected, disabled: !pick && !node}} disabled={!pick && !node} onPress={pick}
      onLongPress={node ? () => diagnose(node) : undefined}
      style={({pressed}) => [StyleSheet.absoluteFill, {borderRadius: 11, backgroundColor: pressed ? colors.raised : 'transparent'}]} />
    <View pointerEvents="none" style={{flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4}}>
      {kindIcon}<NodeName name={name} size={titleSize} lines={1} />
      {chainDetail && <Label size={10} muted lines={1} style={{maxWidth: '55%', flexShrink: 1}}>{chainDetail}</Label>}
    </View>
    {testButton}
  </View>;
  const title = <NodeName name={name} size={titleSize} lines={desktop ? 2 : 1} />;
  const editButton = chainId && editChain && <Interactive accessibilityRole="button" accessibilityLabel={`编辑链式代理 ${name}`}
    onPress={() => editChain(chainId)}
    style={({pressed}) => ({width: 26, height: desktop ? 28 : mobileTitleHeight, flexShrink: 0,
      alignItems: 'center', justifyContent: 'center', opacity: pressed ? .65 : 1})}>
    <Icon name="edit" size={desktop ? 17 : 15} color={colors.muted} />
  </Interactive>;
  return <View ref={card} collapsable={false} onPointerEnter={desktop ? showName : undefined} onPointerLeave={desktop ? hideName : undefined}
    style={{width, height, paddingHorizontal: desktop ? 14 : 8, paddingTop: desktop ? 8 : mobileTopPadding, paddingBottom: desktop ? 6 : 3,
    backgroundColor: colors.card, borderRadius: radius, borderWidth: 1, borderColor, justifyContent: 'space-between'}}>
    <Interactive accessibilityRole="button" accessibilityLabel={label} accessibilityHint={choiceHint}
      accessibilityState={{selected, disabled: !pick}} disabled={!pick} onPress={pick}
      style={({pressed}) => [StyleSheet.absoluteFill, {borderRadius: radius, backgroundColor: pressed ? colors.raised : 'transparent'}]} />
    <View pointerEvents="box-none" style={{height: desktop ? 39 + desktopNameHeightIncrease : mobileTitleHeight,
      flexDirection: 'row', gap: desktop ? 6 : 3, overflow: 'hidden', justifyContent: 'space-between', alignItems: desktop ? 'flex-start' : 'center'}}>
      {/* 桌面标题可换行，图标只对齐 Label 的首行行高。 */}
      {kindIcon && (desktop ? <View pointerEvents="none" style={{height: titleSize * 1.5, justifyContent: 'center'}}>{kindIcon}</View> : kindIcon)}
      <View pointerEvents="none" style={{flex: 1, minWidth: 0, flexDirection: 'row'}}>{title}</View>
      {selected && <View pointerEvents="none" style={{width: 20, height: 20, flexShrink: 0, borderRadius: 10, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center'}}>
        <Icon name="check" size={15} color={colors.onAccent} />
      </View>}
      {/* 自建链路和订阅链路为两端协议保留相同宽度，编辑操作放在标题右侧。 */}
      {editButton}
    </View>
    <View pointerEvents="box-none" style={{height: desktop ? 28 : mobileActionHeight, flexDirection: 'row', alignItems: 'center', gap: desktop ? 4 : 2}}>
      <View pointerEvents="none" style={{flexShrink: 1, minWidth: 0}}>
        <Label size={desktop ? protocolFontSize : 11} muted lines={!desktop && chainDetail ? 2 : 1}>{detail}</Label>
      </View>
      {node && <Interactive accessibilityRole="button" accessibilityLabel={`诊断 ${name}`} onPress={() => diagnose(node)}
        style={({pressed}) => ({width: desktop ? 28 : 30, height: desktop ? desktopProtocolFontSize * 1.5 : mobileActionHeight,
          flexShrink: 0, alignItems: 'center', justifyContent: 'center', opacity: pressed ? .65 : 1})}>
        <Icon name="diagnoseScan" size={desktop ? desktopProtocolFontSize : 17} color={colors.muted} />
      </Interactive>}
      {testButton}
    </View>
  </View>;
});
