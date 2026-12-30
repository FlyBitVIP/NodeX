import {createContext, useCallback, useContext, useMemo, useSyncExternalStore} from 'react';
import type {ClientController, ClientState, ProfileDocument} from '@nodex/contracts';
import type {Colors} from './theme';
import type {IconName} from './icons';
import type {EditorOrigin} from './profile-route';
import type {RoutingEntry} from './routing-flow';
import {selectSnapshot} from './snapshot-selection';
import type {MenuFrame, MenuMeasurable} from './menu-position';

export type Page = 'home' | 'nodes' | 'profiles' | 'account' | 'settings' | 'plans' | 'orders' | 'announcements' | 'tutorials' | 'tickets' | 'logs' | 'update'
  | 'general' | 'advanced' | 'resources' | 'dns' | 'about' | 'appearance' | 'profileEditor' | 'nodeDiagnosis' | 'services' | 'addProfileLink' | 'addProfileFile' | 'connections' | 'statistics' | 'routing' | 'routingScripts' | 'routingScriptHelp' | 'proxyChains' | 'proxyChainEditor' | 'mitm' | 'configBackup' | 'appAccess' | 'mobileShortcuts';

export interface MenuItem {id?: string; title: string; icon?: IconName; danger?: boolean; selected?: boolean; action: () => void}
export type DesktopPlatform = 'windows' | 'macos' | 'linux';

export interface UiContextValue {
  client: ClientController;
  colors: Colors;
  desktop: boolean;
  desktopPlatform?: DesktopPlatform;
  contentWidth: number;
  /** 弹窗或菜单打开时，原生子窗口让出显示区域，网页会话保持不变。 */
  nativeSurfaceBlocked?: boolean;
  page: Page;
  editorOrigin?: EditorOrigin;
  accountProfileId?: string;
  proxyChainId?: string;
  proxyChainOrigin?: 'nodes' | 'proxyChains';
  routingEntry?: RoutingEntry;
  nodeGroup: string;
  setNodeGroup: (group: string) => void;
  navigate: (page: Page, entityId?: string) => void;
  registerEditorLeave: (guard: (after: () => void) => void) => () => void;
  openProfileAccount: (profileId: string) => void;
  openProfileDocument: (profileId: string, kind: ProfileDocument['kind']) => void;
  openProxyChainEditor: (chainId?: string) => void;
  openRouting: (entry: RoutingEntry) => void;
  run: (command: string, payload?: Record<string, unknown>) => Promise<boolean>;
  confirm: (title: string, message: string, action: () => void) => void;
  notify: (message: string, level?: 'error' | 'warning') => void;
  showTooltip: (id: string, message: string, anchor: MenuMeasurable | null) => void;
  hideTooltip: (id?: string) => void;
  openMenu: (x: number, y: number, items: MenuItem[], dropdown?: MenuFrame) => void;
}

export const UiContext = createContext<UiContextValue | null>(null);
// 高频探针快照不应让每一个文字、图标和输入框订阅整个业务状态。
export const UiVisualContext = createContext<Pick<UiContextValue, 'colors' | 'desktop' | 'desktopPlatform'> | null>(null);
export function useVisualUi() {
  const visual = useContext(UiVisualContext);
  if (!visual) throw new Error('Nodex 外观上下文尚未初始化');
  return visual;
}

export function useUiActions(): UiContextValue {
  const value = useContext(UiContext);
  if (!value) throw new Error('Nodex 界面上下文尚未初始化');
  return value;
}

export function useClientSlice<Slice extends object>(client: ClientController, select: (state: ClientState) => Slice, active = true): Slice {
  // 保留节点页的滚动位置。离开页面时解除高频订阅，重新显示时同步读取最新快照。
  const subscribe = useCallback((listener: () => void) => active ? client.subscribe(listener) : () => {}, [client, active]);
  const read = useMemo(() => selectSnapshot(() => client.getState(), select), [client, select]);
  return useSyncExternalStore(subscribe, read, read);
}

/** 表单和独立原生页面只订阅所用字段，选择函数定义在组件外以复用快照。 */
export function useScopedUi<Slice extends object>(select: (state: ClientState) => Slice, active = true) {
  const ui = useUiActions();
  return {...ui, state: useClientSlice(ui.client, select, active)};
}

export function useUi() {
  const ui = useUiActions();
  const {client} = ui;
  const subscribe = useCallback((listener: () => void) => client.subscribe(listener), [client]);
  const read = useCallback(() => client.getState(), [client]);
  return {...ui, state: useSyncExternalStore(subscribe, read, read)};
}
