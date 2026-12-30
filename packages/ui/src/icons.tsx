import React from 'react';
import {Image, Platform, Text, View} from 'react-native';
import type {ImageSourcePropType} from 'react-native';

export type IconName = 'home' | 'nodes' | 'profiles' | 'user' | 'settings' | 'resources' | 'dns' | 'advanced' | 'general' | 'logs' | 'update' | 'about' | 'back' | 'chevron' | 'check' | 'plus' | 'search' | 'refresh' | 'power' | 'play' | 'minimize' | 'maximize' | 'restore' | 'close' | 'upload' | 'download' | 'brand' | 'file' | 'trash' | 'more' | 'edit' | 'eye' | 'eyeOff' | 'sortOrder' | 'sortName' | 'sortDelay' | 'speed' | 'palette' | 'network' | 'memory' | 'shield' | 'globe' | 'diagnose'
  | 'outbound' | 'ruleMode' | 'globalMode' | 'directMode' | 'activity' | 'sortAscending' | 'sortDescending' | 'chevronDown' | 'chevronUp' | 'devices' | 'wifi' | 'copy' | 'diagnoseScan' | 'help';

const SOURCES: Record<IconName, ImageSourcePropType> = {
  home: require('./assets/icons/home.png'),
  nodes: require('./assets/icons/nodes.png'),
  outbound: require('./assets/icons/outbound.png'),
  ruleMode: require('./assets/icons/rule-mode.png'),
  globalMode: require('./assets/icons/global-mode.png'),
  directMode: require('./assets/icons/direct-mode.png'),
  activity: require('./assets/icons/activity.png'),
  profiles: require('./assets/icons/profiles.png'),
  user: require('./assets/icons/user.png'),
  settings: require('./assets/icons/settings.png'),
  resources: require('./assets/icons/resources.png'),
  dns: require('./assets/icons/dns.png'),
  advanced: require('./assets/icons/advanced.png'),
  general: require('./assets/icons/general.png'),
  logs: require('./assets/icons/logs.png'),
  update: require('./assets/icons/update.png'),
  about: require('./assets/icons/about.png'),
  help: require('./assets/icons/help.png'),
  back: require('./assets/icons/back.png'),
  chevron: require('./assets/icons/chevron.png'),
  chevronDown: require('./assets/icons/chevron-down.png'),
  chevronUp: require('./assets/icons/chevron-up.png'),
  check: require('./assets/icons/check.png'),
  plus: require('./assets/icons/plus.png'),
  search: require('./assets/icons/search.png'),
  refresh: require('./assets/icons/refresh.png'),
  power: require('./assets/icons/power.png'),
  play: require('./assets/icons/play.png'),
  minimize: require('./assets/icons/minimize.png'),
  maximize: require('./assets/icons/maximize.png'),
  restore: require('./assets/icons/restore.png'),
  close: require('./assets/icons/close.png'),
  upload: require('./assets/icons/upload.png'),
  download: require('./assets/icons/download.png'),
  brand: require('./assets/icons/nodex.png'),
  file: require('./assets/icons/file.png'),
  trash: require('./assets/icons/trash.png'),
  more: require('./assets/icons/more.png'),
  edit: require('./assets/icons/edit.png'),
  eye: require('./assets/icons/eye.png'),
  eyeOff: require('./assets/icons/eye-off.png'),
  sortOrder: require('./assets/icons/sort-order.png'),
  sortAscending: require('./assets/icons/sort-ascending.png'),
  sortDescending: require('./assets/icons/sort-descending.png'),
  sortName: require('./assets/icons/sort-name.png'),
  sortDelay: require('./assets/icons/sort-delay.png'),
  palette: require('./assets/icons/palette.png'),
  network: require('./assets/icons/network.png'),
  devices: require('./assets/icons/devices.png'),
  wifi: require('./assets/icons/wifi.png'),
  copy: require('./assets/icons/copy.png'),
  memory: require('./assets/icons/memory.png'),
  shield: require('./assets/icons/shield.png'),
  globe: require('./assets/icons/globe.png'),
  diagnose: require('./assets/icons/diagnose.png'),
  diagnoseScan: require('./assets/icons/diagnose-scan.png'),
  speed: require('./assets/icons/speed.png'),
};

/** SVG 主源离线生成 PNG；所有宿主使用原生位图，不依赖旋转 View 或系统图标字体。
 * RNW Fabric ImageComponentView 的 D2D Flood/Composite 实现支持 tintColor。
 */
export function Icon({name, size = 22, color = '#A0A0A0'}: {
  name: IconName; size?: number; color?: string; background?: string;
}) {
  return <View pointerEvents="none" accessible={false} style={{width: size, height: size}}><Image accessible={false} source={SOURCES[name]} resizeMode="contain"
    style={{width: size, height: size, ...(name === 'brand' ? {} : {tintColor: color})}} /></View>;
}

const WINDOW_GLYPHS = {minimize: '\uE921', maximize: '\uE922', restore: '\uE923', close: '\uE8BB'} as const;

/** 窗口按钮由标题栏传入前景色，包括关闭按钮悬停时的白色。 */
export function WindowControlGlyph({name, color}: {name: keyof typeof WINDOW_GLYPHS; color: string}) {
  if (Platform.OS === 'macos') {
    // macOS 使用 16 × 16 画布绘制约 12 点的细线，避免位图着色失败时显示白色原图。
    const line = {position: 'absolute' as const, top: 7.5, height: 1, backgroundColor: color};
    const stroke = {position: 'absolute' as const, borderColor: color};
    return <View pointerEvents="none" accessible={false} style={{width: 16, height: 16}}>
      {name === 'minimize' && <View style={{...line, left: 2, width: 12}} />}
      {name === 'maximize' && <View style={{...stroke, left: 2, top: 2, width: 12, height: 12, borderWidth: 1}} />}
      {name === 'restore' && <>
        {/* 仅画后窗露出的两条折线，前窗内部保持透明，适应普通和悬停底色。 */}
        <View style={{...stroke, left: 5, top: 2, width: 9, height: 3, borderLeftWidth: 1, borderTopWidth: 1}} />
        <View style={{...stroke, left: 11, top: 2, width: 3, height: 9, borderRightWidth: 1, borderBottomWidth: 1}} />
        <View style={{...stroke, left: 2, top: 5, width: 9, height: 9, borderWidth: 1}} />
      </>}
      {name === 'close' && (['45deg', '-45deg'] as const).map(rotate =>
        <View key={rotate} style={{...line, left: 0, width: 16, transform: [{rotate}]}} />)}
    </View>;
  }
  if (Platform.OS !== 'windows') return <Icon name={name} color={color} size={16} />;
  return <View pointerEvents="none" accessible={false}>
    <Text accessible={false} allowFontScaling={false} selectable={false}
      style={{fontFamily: 'Segoe MDL2 Assets', fontSize: 13, color}}>
      {WINDOW_GLYPHS[name]}
    </Text>
  </View>;
}

/** Windows 连接按钮使用系统矢量字形并按自然尺寸居中，避免放大后的位图在着色面内被裁切。 */
export function ConnectionGlyph({name, size, color}: {name: 'play' | 'power'; size: number; color: string}) {
  if (Platform.OS !== 'windows') return <Icon name={name} size={size} color={color} />;
  return <Text accessible={false} allowFontScaling={false} selectable={false}
    style={{fontFamily: 'Segoe MDL2 Assets', fontSize: size * (name === 'play' ? .65 : .8), color}}>
    {name === 'play' ? '\uF5B0' : '\uE7E8'}
  </Text>;
}
