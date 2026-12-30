import React from 'react';
import {Image, View} from 'react-native';
import {FLAG_IMAGES} from './flags';
import {Icon} from './icons';
import {useVisualUi as useUi} from './context';
import {Label} from './primitives';
import {nodeNameParts} from './model';

/** 只替换旗帜的显示，不修改作为策略组/测速身份的原始 name。 */
export function NodeName({name, size = 13, lines = 2, compact = false}: {name: string; size?: number; lines?: number; compact?: boolean}) {
  const {colors} = useUi();
  if (lines === 1) {
    // 保留常见的前置国旗，余下的完整名称交给一个原生 Text 做末尾省略，避免多段文本分别换行。
    const first = nodeNameParts(name)[0];
    const flag = first?.code && FLAG_IMAGES[first.code];
    return <View style={{flex: compact ? undefined : 1, flexShrink: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 3}}>
      {!!flag && <Image source={flag} accessible={false} resizeMode="contain" style={{width: size * 1.45, height: size * 1.45}} />}
      <Label size={size} lines={1} style={{flexShrink: 1}}>{flag ? name.slice(first.text.length).trimStart() : name}</Label>
    </View>;
  }
  return <View style={{flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 3}}>
    {nodeNameParts(name).map((part, index) => part.code ? FLAG_IMAGES[part.code]
      ? <Image key={index} source={FLAG_IMAGES[part.code]} accessible={false} style={{width: size * 1.45, height: size * 1.45}} resizeMode="contain" />
      : <Icon key={index} name="globe" size={size + 2} color={colors.muted} />
      : <Label key={index} size={size} lines={lines} style={{flexShrink: 1}}>{part.text}</Label>)}
  </View>;
}
