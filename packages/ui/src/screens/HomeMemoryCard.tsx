import React from 'react';
import {View} from 'react-native';
import {useUi} from '../context';
import {Icon} from '../icons';
import {bytes} from '../model';
import {Card, Label, Row} from '../primitives';

function sampledBytes(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

/** 桌面首页按同一份快照的应用和内核进程读数绘图。先加原始字节再格式化，避免用四舍五入后的数值计算占比。 */
export function HomeMemoryCard() {
  const {state, colors} = useUi();
  const observed = state.coreObserved && !state.coreError;
  const app = sampledBytes(observed ? state.core.applicationMemory : undefined);
  const kernel = sampledBytes(observed ? state.core.memory : undefined);
  const total = app !== undefined && kernel !== undefined ? app + kernel : undefined;
  const appPercent = total !== undefined && total > 0 && app !== undefined ? app / total * 100 : undefined;
  const [amount, unit] = bytes(total, '', 1).split(' ');
  const kernelColor = `${colors.accent}73`;
  const parts = [
    {label: '应用', value: app, color: colors.accent},
    {label: '内核', value: kernel, color: kernelColor},
  ];
  return <Card style={{flex: 1, minWidth: 0, minHeight: 165, gap: 7}}>
    <Row style={{gap: 8}}><Icon name="memory" size={17} color={colors.muted} /><Label size={13} weight="600" muted>内存信息</Label></Row>
    <Row style={{alignItems: 'baseline', gap: 3}}>
      <Label size={24} weight="700">{amount}</Label>{unit && <Label size={12} weight="600" muted>{unit}</Label>}
    </Row>
    <View style={{marginTop: 'auto', gap: 8}}>
      {/* 缺少任一读数或合计为零时只显示底轨，避免将未知内存画成 0% 或 100%。 */}
      <View testID="home-memory-bar" style={{height: 8, flexDirection: 'row', borderRadius: 4, overflow: 'hidden', backgroundColor: appPercent === undefined ? colors.raised : colors.card}}>
        {appPercent !== undefined && <>
          <View style={{width: `${appPercent}%`, backgroundColor: colors.accent}} />
          <View style={{flex: 1, backgroundColor: kernelColor}} />
        </>}
      </View>
      <Row style={{flexWrap: 'wrap', columnGap: 15, rowGap: 3}}>
        {parts.map(part => <Row key={part.label} style={{gap: 5}}>
          <View style={{width: 8, height: 8, borderRadius: 4, backgroundColor: part.color}} />
          <Label size={12} muted>{part.label}</Label>
          <Label size={12} weight="600">{bytes(part.value, '', 1)}</Label>
        </Row>)}
      </Row>
    </View>
  </Card>;
}
