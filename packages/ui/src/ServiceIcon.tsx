import React from 'react';
import {Image, View} from 'react-native';
import type {ImageSourcePropType} from 'react-native';
import type {ServiceID} from '@nodex/contracts';
import {useVisualUi} from './context';

const SOURCES: Record<ServiceID, ImageSourcePropType> = {
  google: require('./assets/services/google.png'), github: require('./assets/services/github.png'),
  youtube: require('./assets/services/youtube.png'), chatgpt: require('./assets/services/openai.png'),
  claude: require('./assets/services/claude.png'), gemini: require('./assets/services/gemini.png'),
  netflix: require('./assets/services/netflix.png'), 'disney-plus': require('./assets/services/disneyplus.png'),
  'prime-video': require('./assets/services/primevideo.png'), spotify: require('./assets/services/spotify.png'),
  tiktok: require('./assets/services/tiktok.png'), discord: require('./assets/services/discord.png'),
  bilibili: require('./assets/services/bilibili.png'),
};

/** 使用本地图标，明暗主题下均跟随正文颜色。 */
export function ServiceIcon({name, size = 40, dot, background, dimmed = false}: {name: ServiceID; size?: number; dot?: string; background?: string; dimmed?: boolean}) {
  const {colors} = useVisualUi();
  return <View accessible={false} pointerEvents="none" style={{width: size, height: size, flexShrink: 0, borderRadius: Math.round(size * .3), backgroundColor: background ?? colors.raised, justifyContent: 'center', alignItems: 'center'}}>
    <Image accessible={false} source={SOURCES[name]} resizeMode="contain" style={{width: size * .6, height: size * .6, tintColor: colors.muted, opacity: dimmed ? .45 : 1}} />
    {dot && <View style={{position: 'absolute', right: -1, bottom: -1, width: 10, height: 10, borderRadius: 5, backgroundColor: dot, borderWidth: 2, borderColor: background ?? colors.raised}} />}
  </View>;
}

export function ServiceBolt({size = 19, color}: {size?: number; color: string}) {
  return <Image accessible={false} source={require('./assets/services/bolt.png')} resizeMode="contain" style={{width: size, height: size, tintColor: color}} />;
}
