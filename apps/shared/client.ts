import {Platform} from 'react-native';
import {createClient} from '@nodex/client';
import {nativeTransport} from './native';

// 客户端控制器属于进程级单例，切主题、导航、窗口缩放都不重建内核。
export const client = createClient(nativeTransport, {platform: Platform.OS, separateSelections: true});
