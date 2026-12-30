import React from 'react';
import {AppState} from 'react-native';
import {NodexApp} from '@nodex/ui';
import {client} from '../shared/client';
import {SafeAreaProvider, useSafeAreaInsets} from 'react-native-safe-area-context';
import {mobileShortcutSource} from './mobileShortcuts';

function MobileContent({profileDraft}: {profileDraft?: string}) {
  const safeInsets = useSafeAreaInsets();
  return <NodexApp client={client} safeInsets={safeInsets} mobileShortcutSource={mobileShortcutSource} profileDraft={profileDraft} />;
}

/** 系统在后台处理小组件时只启动命令监听；用户第一次真正打开页面时才执行首页的启动任务。 */
export default function App({nodexBackgroundLaunch = false, nodexProfileDraft}: {nodexBackgroundLaunch?: boolean; nodexProfileDraft?: string} = {}) {
  const [showContent, setShowContent] = React.useState(!nodexBackgroundLaunch);
  React.useEffect(() => {
    if (showContent) return;
    const listener = AppState.addEventListener('change', next => {
      if (next === 'active') setShowContent(true);
    });
    if (AppState.currentState === 'active') setShowContent(true);
    return () => listener.remove();
  }, [showContent]);
  if (!showContent) return null;
  return <SafeAreaProvider><MobileContent profileDraft={nodexProfileDraft} /></SafeAreaProvider>;
}
