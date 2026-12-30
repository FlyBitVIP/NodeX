import 'react-native-url-polyfill/auto';
/**
 * @format
 */

import { AppRegistry, Platform } from 'react-native';
import { name as appName } from './app.json';

// 后台磁贴冷启动时只加载连接控制器，不创建首页、导航或 WebView。
AppRegistry.registerComponent(appName, () => require('./App').default);
if (Platform.OS === 'android') {
  AppRegistry.registerHeadlessTask('NodexConnectVpn', () => require('./systemVpnControl').connectFromAndroidTile);
  AppRegistry.registerHeadlessTask('NodexWidgetMode', () => require('./systemVpnControl').changeAndroidWidgetMode);
} else if (Platform.OS === 'ios') {
  // 系统可以只在后台启动 App Intent。订阅在 JS 就绪时领取，无需等待首页挂载或切到前台。
  require('./systemVpnControl').listenForIosVpnControl();
}
