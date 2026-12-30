import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Animated, AppState, BackHandler, FlatList, Image, Platform, Pressable, ScrollView, StatusBar, StyleSheet, useColorScheme, useWindowDimensions, View} from 'react-native';
import {DEFAULT_BACKGROUND_FIT, DEFAULT_MOBILE_STARTUP_PAGE, type BackgroundFit, type ClientController, type ClientState, type ProfileDocument} from '@nodex/contracts';
import {profileAccountDestination} from '@nodex/client';
import type {LayoutChangeEvent} from 'react-native';
import {UiContext, UiVisualContext, useClientSlice, useScopedUi, type MenuItem, type Page, type UiContextValue} from './context';
import {DESKTOP_TITLE_BAR_HEIGHT, WindowDialogHost} from './window-dialog';
import {colorsFor, type Colors} from './theme';
import {Button, IconButton, Interactive, Label, Overlay, Row} from './primitives';
import {FormScrollView, useKeyboardInset} from './keyboard';
import {EdgeBackArea} from './EdgeBackArea';
import {Icon, WindowControlGlyph} from './icons';
import {TooltipBubble} from './Tooltip';
import {HomeScreen, homeFitsWindow} from './screens/Home';
import {ServiceDrawer} from './screens/Services';
import {NodesScreen} from './screens/Nodes';
import {ProxyChainsScreen} from './screens/ProxyChains';
import {ConnectionsScreen} from './screens/Connections';
import {StatisticsScreen} from './screens/Statistics';
import {ConfigBackupScreen} from './screens/ConfigBackup';
import {AppAccessScreen} from './screens/AppAccess';
import {RoutingScreen} from './screens/Routing';
import {RoutingScriptHelpScreen} from './screens/RoutingScriptHelp';
import {RoutingScriptsScreen} from './screens/RoutingScripts';
import {MitmScreen} from './screens/Mitm';
import {ProfilesScreen} from './screens/Profiles';
import {ProfileImportScreen} from './screens/ProfileImport';
import {MobileShortcutsScreen, useMobileShortcuts} from './screens/MobileShortcuts';
import type {MobileShortcutSource} from './mobile-shortcuts';
import {AccountScreen, OrdersScreen, PlansScreen} from './screens/Account';
import {ContentScreen, TicketsScreen} from './screens/Content';
import {AboutScreen, AdvancedScreen, AppearanceScreen, GeneralScreen, SettingsScreen} from './screens/Settings';
import {BackgroundUpdateProgress, LogsScreen, UpdateScreen} from './screens/System';
import {DnsScreen, ResourcesScreen, NodeDiagnosisScreen} from './screens/Tools';
import {ProfileEditorScreen} from './screens/ProfileEditor';
import {afterDocumentClosed, createEditorNavigation, navigateTo, type PageRoute} from './profile-route';
import {guardedEditors, isAccountPage, pageNavigation, settingsItem, visibleNavigation, type NavigationItem} from './page-navigation';
import type {RoutingEntry} from './routing-flow';
import {measureMenuFrame, menuContentHeight, menuPosition, MENU_PADDING, MENU_ROW_HEIGHT, type MenuFrame} from './menu-position';
import {DESKTOP_FONT_OFFSET} from './model';
import {TextSizeOffsetContext, UiText as Text} from './typography';

const settingsColumn = {width: '100%', maxWidth: 1200, alignSelf: 'center'} as const;

const ResidentNodes = React.memo(NodesScreen);

const WallpaperLayer = React.memo(function WallpaperLayer({uri, fit}: {uri: string; fit: BackgroundFit}) {
  const windowsRepeat = Platform.OS === 'windows' && fit === 'repeat';
  const source = useMemo(() => ({uri}), [uri]);
  const frame = useRef<{width: number; height: number} | undefined>(undefined);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [revision, setRevision] = useState<number | undefined>(windowsRepeat ? undefined : 0);
  useEffect(() => () => {if (settleTimer.current !== undefined) clearTimeout(settleTimer.current);}, []);

  function resizeTiles({nativeEvent: {layout: {width, height}}}: LayoutChangeEvent) {
    if (width <= 0 || height <= 0) return;
    const previous = frame.current;
    if (previous?.width === width && previous.height === height) return;
    frame.current = {width, height};
    // Windows 平铺位图按初次布局的尺寸生成，先等容器有尺寸再加载。
    if (!previous) {
      setRevision(0);
      return;
    }
    // 等窗口缩放结束再重绘，避免拖动时连续解码。
    if (settleTimer.current !== undefined) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = undefined;
      setRevision(value => (value ?? 0) + 1);
    }, 120);
  }

  return <View testID="nodex-wallpaper" pointerEvents="none" style={StyleSheet.absoluteFill}
    onLayout={windowsRepeat ? resizeTiles : undefined}>
    {revision !== undefined && <Image key={revision} source={source} resizeMode={fit} fadeDuration={0} accessibilityIgnoresInvertColors
      style={{width: '100%', height: '100%'}} />}
  </View>;
});

const Screen = React.memo(function Screen({page, profileDraft}: {page: Page; profileDraft?: string}) {
  switch (page) {
    case 'home': return <HomeScreen />;
    case 'profileEditor': return <ProfileEditorScreen />;
    case 'appearance': return <AppearanceScreen />;
    case 'nodeDiagnosis': return <NodeDiagnosisScreen />;
    case 'connections': return <ConnectionsScreen />;
    case 'statistics': return <StatisticsScreen />;
    case 'configBackup': return <ConfigBackupScreen />;
    case 'appAccess': return <AppAccessScreen />;
    case 'routing': return <RoutingScreen />;
    case 'routingScripts': return <RoutingScriptsScreen />;
    case 'routingScriptHelp': return <RoutingScriptHelpScreen />;
    case 'proxyChains': case 'proxyChainEditor': return <ProxyChainsScreen />;
    case 'mitm': return <MitmScreen />;
    case 'profiles': return <ProfilesScreen />;
    case 'addProfileLink': case 'addProfileFile': return <ProfileImportScreen key={page} kind={page} profileDraft={profileDraft} />;
    case 'account': return <AccountScreen />;
    case 'plans': return <PlansScreen />;
    case 'orders': return <OrdersScreen />;
    case 'announcements': return <ContentScreen key="announcements" kind="announcements" />;
    case 'tutorials': return <ContentScreen key="tutorials" kind="tutorials" />;
    case 'tickets': return <TicketsScreen />;
    case 'logs': return <LogsScreen />;
    case 'update': return <UpdateScreen />;
    case 'general': return <GeneralScreen />;
    case 'advanced': return <AdvancedScreen />;
    case 'about': return <AboutScreen />;
    case 'resources': return <ResourcesScreen />;
    case 'dns': return <DnsScreen />;
    default: return <SettingsScreen />;
  }
});

function shellState(state: ClientState) {
  return {
    ready: state.ready, storageLoadError: state.storageLoadError, theme: state.theme, appearance: state.appearance, profiles: state.profiles,
    startupPage: state.settings?.startupPage,
    connected: state.coreObserved === true && !state.coreError && state.core.state === 'running',
    hasProfileDocument: !!state.profileDocument,
    notice: state.notice, noticeLevel: state.noticeLevel, alerts: state.alerts,
  };
}

const titleBarState = (state: ClientState) => ({windowMaximized: state.windowMaximized});

/** 独立可拖拽区域不覆盖按钮；原生窗口操作不触碰内核生命周期。 */
function DesktopWindowBar() {
  const {state, colors, run} = useScopedUi(titleBarState);
  const windowForeground = colors.dark ? colors.text : '#000000';
  const [hover, setHover] = useState('');
  const macos = Platform.OS === 'macos';
  const macDrag = macos ? {testID: 'nodex-window-drag-region', collapsable: false,
    pointerEvents: 'box-only' as const, mouseDownCanMoveWindow: true} : {};
  return <Row style={{height: DESKTOP_TITLE_BAR_HEIGHT, gap: 0, backgroundColor: colors.card, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.divider}}>
    <View {...macDrag}
      style={{flex: 1, height: '100%', flexDirection: 'row', alignItems: 'center', paddingLeft: 24, gap: 9}}>
      <Icon name="brand" size={19} /><Text selectable={false} style={{fontSize: 14, fontWeight: '600', color: colors.text}}>Nodex</Text>
    </View>
    {(['minimize', 'maximize', 'close'] as const).map(action => <Interactive key={action} accessibilityRole="button"
      {...(macos ? {testID: `nodex-window-${action}`, mouseDownCanMoveWindow: false} : {})}
      accessibilityLabel={action === 'minimize' ? '最小化' : action === 'maximize' ? state.windowMaximized ? '还原窗口' : '最大化' : '关闭窗口'}
      onHoverIn={() => setHover(action)} onHoverOut={() => setHover('')} onPress={() => {void run(`window.${action}`);}}
      style={{width: 46, height: DESKTOP_TITLE_BAR_HEIGHT, alignItems: 'center', justifyContent: 'center', backgroundColor: hover === action ? action === 'close' ? '#D53E3E' : colors.raised : 'transparent'}}>
      <WindowControlGlyph name={action === 'maximize' && state.windowMaximized ? 'restore' : action}
        color={hover === 'close' && action === 'close' ? '#FFFFFF' : windowForeground} />
    </Interactive>)}
  </Row>;
}

interface Dialog {title: string; message: string; action: () => void}
interface Popup {origin: Page; x: number; y: number; host: MenuFrame; items: MenuItem[]; dropdown?: MenuFrame}

const menuItemKey = (item: MenuItem, index: number) => item.id === undefined ? `index:${index}` : `item:${item.id}`;
const menuItemLayout = (_: ArrayLike<MenuItem> | null | undefined, index: number) => ({
  length: MENU_ROW_HEIGHT, offset: MENU_PADDING + index * MENU_ROW_HEIGHT, index,
});

/** 菜单遮罩和列表分层，短菜单没有滚动手势，长菜单只挂载可见范围。 */
const AnchoredMenu = React.memo(function AnchoredMenu({popup, desktop, colors, close}: {
  popup: Popup; desktop: boolean; colors: Colors; close: () => void;
}) {
  const position = menuPosition(popup, popup.host, popup.items.length, desktop);
  const renderItem = ({item}: {item: MenuItem}) => <Interactive accessibilityRole="menuitem" accessibilityLabel={item.title}
    accessibilityState={item.selected === undefined ? undefined : {selected: item.selected}}
    onPress={() => {close(); item.action();}} style={({pressed}) => ({
      height: MENU_ROW_HEIGHT, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, borderRadius: 7,
      backgroundColor: pressed || item.selected ? colors.raised : 'transparent',
    })}>
    {item.icon && <Icon name={item.icon} size={18} color={item.danger ? colors.negative : colors.muted} />}
    <Label size={13} lines={2} style={[{flex: 1, color: item.danger ? colors.negative : item.selected && !colors.dark ? colors.accentText : colors.text},
      desktop && {lineHeight: 19}]}>{item.title}</Label>
    {item.selected && <Icon name="check" size={16} color={colors.accentText} />}
  </Interactive>;
  const fits = menuContentHeight(popup.items.length) <= position.height;
  return <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, {zIndex: 30}]}>
    {/* 非零 alpha 为原生透明区域提供稳定的鼠标和触摸命中区。 */}
    <Pressable testID="anchored-menu-backdrop" accessibilityRole="button" accessibilityLabel="关闭菜单" onPress={close}
      style={[StyleSheet.absoluteFill, {backgroundColor: 'rgba(0,0,0,0.015)'}]} />
    <View testID="anchored-menu" accessibilityViewIsModal onAccessibilityEscape={close}
      style={{position: 'absolute', ...position, zIndex: 1, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border, backgroundColor: colors.card, elevation: 10, overflow: 'hidden'}}>
      {fits ? <View style={{padding: MENU_PADDING}}>{popup.items.map((item, index) =>
        <React.Fragment key={menuItemKey(item, index)}>{renderItem({item})}</React.Fragment>)}</View> :
        <FlatList data={popup.items} keyExtractor={menuItemKey} renderItem={renderItem} getItemLayout={menuItemLayout}
          keyboardShouldPersistTaps="always" initialNumToRender={8} maxToRenderPerBatch={8} windowSize={3}
          contentContainerStyle={{padding: MENU_PADDING}} />}
    </View>
  </View>;
});

/** 不订阅每秒流量快照；选中态切换时重建颜色承载层，避免 RNW 透明背景残留。 */
const SidebarItem = React.memo(function SidebarItem({page, title, icon, active, colors, navigate}: NavigationItem & {
  active: boolean; colors: Colors; navigate: (page: Page) => void;
}) {
  const foreground = active ? colors.accentText : colors.muted;
  return <Interactive accessibilityRole="button" accessibilityLabel={title} testID={`nav-${page}`}
    accessibilityState={{selected: active}} onPress={() => navigate(page)}
    style={{height: 64, marginHorizontal: 6, marginVertical: 2}}>
    <View key={active ? 'active' : 'idle'} pointerEvents="none" style={{height: 64, borderRadius: 13, alignItems: 'center', justifyContent: 'center', gap: 5,
      backgroundColor: active ? colors.raised : 'transparent'}}>
      {active && <View style={{position: 'absolute', left: 0, top: 19, height: 26, width: 3, borderRadius: 2, backgroundColor: colors.accent}} />}
      {/* RNW 只更新 tintColor 时可能保留已加载位图的旧画刷。仅在实际前景色变化时替换这张图标。 */}
      <Icon key={Platform.OS === 'windows' ? foreground : undefined} name={icon} size={23} color={foreground} />
      {/* 标签占满整行，避免 Windows 高 DPI 下宽度取整导致汉字换行。 */}
      <Text selectable={false} numberOfLines={1} style={{alignSelf: 'stretch', textAlign: 'center',
        fontSize: 9, lineHeight: 14.4, color: foreground}}>{title}</Text>
    </View>
  </Interactive>;
});

const mobileNavStyles = StyleSheet.create({
  frame: {position: 'absolute', bottom: 0, left: 0, right: 0, alignItems: 'center', paddingHorizontal: 16, paddingTop: 4, paddingBottom: 8},
  bar: {
    flexDirection: 'row', width: '100%', padding: 4, borderRadius: 32,
    borderWidth: StyleSheet.hairlineWidth, elevation: 5,
    shadowColor: '#000000', shadowOffset: {width: 0, height: 4}, shadowRadius: 12,
  },
  tab: {
    flex: 1, minWidth: 0, minHeight: 48, alignItems: 'center', justifyContent: 'center',
    paddingVertical: 4, borderRadius: 26, gap: 1,
  },
});

function MobileNavBar({items, activePage, colors, surfaceOpacity, navigate, onLayout}: {
  items: NavigationItem[];
  activePage: Page | undefined;
  colors: Colors;
  surfaceOpacity: number;
  navigate: (page: Page) => void;
  onLayout: (event: LayoutChangeEvent) => void;
}) {
  // 仅胶囊自身着色，四周留空并允许手势落到下方页面；壁纸透明度也作用于胶囊底色。
  const backgroundColor = colors.opaqueCard + Math.round(surfaceOpacity * 230).toString(16).padStart(2, '0');
  return <View pointerEvents="box-none" onLayout={onLayout} style={mobileNavStyles.frame}>
    <View testID="mobile-tab-bar" accessibilityRole="tablist" style={[mobileNavStyles.bar, {
      maxWidth: items.length * 72 + 8, backgroundColor, borderColor: colors.border, shadowOpacity: colors.dark ? .32 : .14,
    }]}>
      {items.map(({page, title, icon}) => {
        const active = activePage === page;
        const foreground = active ? colors.accentText : colors.muted;
        return <Interactive key={page} testID={`nav-${page}`} accessibilityRole="tab" accessibilityLabel={title}
          accessibilityState={{selected: active}} onPress={() => navigate(page)}
          style={({pressed}) => [mobileNavStyles.tab, (active || pressed) && {backgroundColor: colors.raised}]}>
          <Icon name={icon} size={21} color={foreground} />
          <Label size={11} lines={1} weight={active ? '600' : '400'} style={{color: foreground}}>{title}</Label>
        </Interactive>;
      })}
    </View>
  </View>;
}

/** 界面只订阅共享控制器；主题、窗口大小和页面切换均不重建核心。 */
export function NodexApp({client, safeInsets, onTrayChange, desktopHost, mobileShortcutSource, profileDraft}: {
  client: ClientController;
  safeInsets?: {top: number; right: number; bottom: number; left: number};
  onTrayChange?: (dark: boolean, connected: boolean, nodeGroup: string, setNodeGroup: (name: string) => void) => void;
  desktopHost?: 'linux';
  mobileShortcutSource?: MobileShortcutSource;
  profileDraft?: string;
}) {
  const {width, height} = useWindowDimensions();
  const desktopPlatform = Platform.OS === 'windows' || Platform.OS === 'macos' ? Platform.OS : desktopHost;
  const desktop = desktopPlatform !== undefined;
  const systemTheme = useColorScheme();
  const state = useClientSlice(client, shellState);
  const hasFBoard = useMemo(() => state.profiles.some(profile => profile.apiType === 'fboard'), [state.profiles]);
  const hasAccount = useMemo(() => state.profiles.some(profileAccountDestination), [state.profiles]);
  const visibleNav = useMemo(() => visibleNavigation(desktop, hasAccount), [hasAccount, desktop]);
  const mobileNav = useMemo(() => [...visibleNav, settingsItem], [visibleNav]);
  const [mobileNavHeight, setMobileNavHeight] = useState(70);
  const measureMobileNav = useCallback(({nativeEvent: {layout}}: LayoutChangeEvent) => setMobileNavHeight(layout.height), []);
  const dark = state.theme === 'dark' || (state.theme === 'system' && systemTheme === 'dark');
  const wallpaper = state.appearance?.background;
  const wallpaperFit = state.appearance?.backgroundFit ?? DEFAULT_BACKGROUND_FIT;
  const surfaceOpacity = wallpaper ? state.appearance?.backgroundOpacity ?? 1 : 1;
  const colors = useMemo(() => colorsFor(dark, desktop, state.appearance?.accentColor, surfaceOpacity),
    [dark, desktop, state.appearance?.accentColor, surfaceOpacity]);
  const visual = useMemo(() => ({colors, desktop, desktopPlatform}), [colors, desktop, desktopPlatform]);
  const launchPage = !desktop && state.ready ? state.startupPage ?? DEFAULT_MOBILE_STARTUP_PAGE : 'home';
  const [selectedRoute, setRoute] = useState<PageRoute>();
  // 只有被系统回收后从文件选择器返回的首次路由需要恢复草稿。
  // 允许名称为空字符串，离开本页后仍按照正常导航新建空表单。
  const initialRoute = useMemo<PageRoute>(() => state.ready && typeof profileDraft === 'string'
    ? {page: 'addProfileFile', profileDraft} : {page: launchPage}, [state.ready, profileDraft, launchPage]);
  const route: PageRoute = selectedRoute ?? initialRoute;
  // 本地设置就绪时只确定一次启动页，从后台恢复或保存设置时保留当前页面。
  useEffect(() => {
    if (state.ready) setRoute(current => current ?? initialRoute);
  }, [state.ready, initialRoute]);
  const [editorNavigation] = useState(createEditorNavigation);
  useEffect(() => () => editorNavigation.cancel(), [client, editorNavigation]);
  const {page, editorOrigin, accountProfileId, proxyChainId, proxyChainOrigin, routingEntry} = route;
  const [managingServices, setManagingServices] = useState(false);
  const drawerOpen = page === 'services';
  const navigation = pageNavigation(route, desktop);
  const {basePage, parent: parentPage, tab} = navigation;
  const showingNodes = basePage === 'nodes';
  useEffect(() => {void client.command('setViewActivity', {page: basePage});}, [client, basePage]);
  const windows = desktopPlatform === 'windows';
  // 常规页读取设置后才展开完整表单，订阅页也会动态增减卡片。Windows 为这两页分别
  // 创建滚动容器并关闭首尾吸附，避免复用上一页的滚动位置或吸附到加载时的边界。
  const windowsGeneral = windows && basePage === 'general';
  const windowsFreeScroll = windowsGeneral || (windows && basePage === 'profiles');
  // 宽屏常规页只限制标题和表单的宽度，让两侧留白也能接收滚轮。
  const constrainPage = desktop && navigation.settings && !windowsGeneral;
  const [nodesVisited, setNodesVisited] = useState(false);
  useEffect(() => {if (showingNodes && state.ready) setNodesVisited(true);}, [showingNodes, state.ready]);
  const [pageOpacity] = useState(() => new Animated.Value(1));
  // RNW 快速卸载页面时可能尚有原生动画引用旧的合成视图。Windows 使用稳定的
  // 普通容器，移动端在卸载前同步停止旧动画，避免跨页面复用已分离的节点。
  const PageSurface = windows ? View : Animated.View;
  React.useLayoutEffect(() => {
    if (windows) return;
    // 原生子窗口和常驻节点列表直接显示，避免切页时重新提交列表的合成动画。
    if (basePage === 'profileEditor' || basePage === 'account' || showingNodes) {pageOpacity.setValue(1); return;}
    pageOpacity.setValue(.75);
    const animation = Animated.timing(pageOpacity, {toValue: 1, duration: 120, useNativeDriver: true, isInteraction: false});
    animation.start(); return () => animation.stop();
  }, [basePage, pageOpacity, showingNodes, windows]);
  const [nodeGroup, setNodeGroup] = useState('');
  // 托盘与页面共享已确认的连接状态和当前分组。流量轮询不触发图标重绘。
  useEffect(() => {onTrayChange?.(dark, state.connected, nodeGroup, setNodeGroup);}, [onTrayChange, dark, state.connected, nodeGroup]);
  const [toast, setToast] = useState<{message: string; id: number}>();
  // 操作反馈进入共享队列；后台日志不会触发弹窗，关闭弹窗也不清空正在处理的错误状态。
  const notify = useCallback((message: string, level: 'error' | 'warning' = 'warning') => {
    void client.command('reportAlert', {message, level}).catch(() => {});
  }, [client]);
  const [tooltip, setTooltip] = useState<{id: string; message: string; anchor: MenuFrame; host: MenuFrame}>();
  const tooltipRequest = useRef<{id: string} | undefined>(undefined);
  const hideTooltip = useCallback((id?: string) => {
    if (!id || tooltipRequest.current?.id === id) tooltipRequest.current = undefined;
    setTooltip(current => !id || current?.id === id ? undefined : current);
  }, []);
  const [dialog, setDialog] = useState<Dialog>();
  const menuHost = useRef<View>(null);
  const menuRequest = useRef(0);
  const hostLayoutVersion = useRef(0);
  const menuHostFrame = useRef<MenuFrame | undefined>(undefined);
  const currentPage = useRef(page); currentPage.current = page;
  const isNodePageActive = useCallback(() => currentPage.current === 'nodes', []);
  const dialogOpen = !!dialog || !!state.alerts?.length;
  const blockingDialog = useRef(dialogOpen); blockingDialog.current = dialogOpen;
  const [popup, setPopup] = useState<Popup>();
  const visiblePopup = !dialogOpen && popup?.origin === page ? popup : undefined;
  const closeMenu = useCallback(() => {++menuRequest.current; setPopup(undefined);}, []);
  const measureHost = useCallback((ready?: (frame: MenuFrame) => void) => {
    const version = hostLayoutVersion.current;
    measureMenuFrame(menuHost.current, frame => {
      if (version !== hostLayoutVersion.current) return;
      menuHostFrame.current = frame;
      ready?.(frame);
    });
  }, []);
  const showTooltip = useCallback<UiContextValue['showTooltip']>((id, message, view) => {
    if (!view || blockingDialog.current) return;
    const request = {id};
    tooltipRequest.current = request;
    // 触发器和宿主都使用实测窗口坐标，避免混用指针像素坐标和最大化前的窗口尺寸。
    measureMenuFrame(view, anchor => {
      if (tooltipRequest.current !== request) return;
      measureHost(host => {
        if (tooltipRequest.current === request && !blockingDialog.current) setTooltip({id, message, anchor, host});
      });
    });
  }, [measureHost]);
  const hostLayout = useCallback(() => {
    ++hostLayoutVersion.current;
    menuHostFrame.current = undefined;
    closeMenu();
    hideTooltip();
    // 窗口尺寸变化时实测宿主坐标。常规点击只需测量当前触发器。
    measureHost();
  }, [closeMenu, hideTooltip, measureHost]);
  const openMenuFrom = useCallback((origin: Page, x: number, y: number, items: MenuItem[], dropdown?: MenuFrame) => {
    if (blockingDialog.current || origin !== currentPage.current || ![x, y].every(Number.isFinite) || !items.length) return;
    const request = ++menuRequest.current;
    const show = (host: MenuFrame) => {
      if (blockingDialog.current || request !== menuRequest.current || origin !== currentPage.current) return;
      hideTooltip();
      setPopup({origin, x, y, items, dropdown, host});
    };
    const cached = menuHostFrame.current;
    if (cached) show(cached); else measureHost(show);
  }, [hideTooltip, measureHost]);
  useEffect(() => {
    if (dialogOpen || (popup && popup.origin !== page)) closeMenu();
    if (dialogOpen) hideTooltip();
  }, [closeMenu, dialogOpen, hideTooltip, page, popup]);
  const openMenu = useCallback((...args: Parameters<UiContextValue['openMenu']>) => openMenuFrom(page, ...args), [openMenuFrom, page]);
  const openNodesMenu = useCallback((...args: Parameters<UiContextValue['openMenu']>) => openMenuFrom('nodes', ...args), [openMenuFrom]);
  const [mainWidth, setMainWidth] = useState<number>();
  const lastContentSize = useRef<{width: number; height: number} | undefined>(undefined);
  const windowStateTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 用实际内容容器宽度排版，不能依赖 Windows 最大化时可能滞后的屏幕尺寸。
  const padding = desktop ? 20 : 16;
  const nodeScrollPadding = desktopPlatform === 'windows' ? padding : 0;
  const contentWidth = Math.max(1, (mainWidth ?? width - (desktop ? 72 : 0)) - padding * 2);
  const run = useCallback(async (command: string, payload?: Record<string, unknown>) => {
    try {await client.command(command, payload); return !client.getState().error;}
    catch (error) {notify(error instanceof Error ? error.message : '操作失败，请重试。', 'error'); return false;}
  }, [client, notify]);
  useEffect(() => {
    if (desktop) void run('window.state');
    return () => {if (windowStateTimer.current) clearTimeout(windowStateTimer.current);};
  }, [desktop, run]);
  const contentLayout = useCallback((event: LayoutChangeEvent) => {
    const {width: nextWidth, height: nextHeight} = event.nativeEvent.layout;
    setMainWidth(nextWidth);
    const previous = lastContentSize.current;
    lastContentSize.current = {width: nextWidth, height: nextHeight};
    if (previous && (previous.width !== nextWidth || previous.height !== nextHeight)) closeMenu();
    // 移动窗口不改变内容尺寸；只在实际宽/高变化时读取 OS 的最大化状态。
    if (!desktop || !previous || (previous.width === nextWidth && previous.height === nextHeight)) return;
    if (windowStateTimer.current) clearTimeout(windowStateTimer.current);
    windowStateTimer.current = setTimeout(() => {void run('window.state');}, 100);
  }, [desktop, run, closeMenu]);
  useEffect(() => {void client.initialize().catch(error => notify(error instanceof Error ? error.message : '初始化失败。', 'error'));}, [client, notify]);
  useEffect(() => {
    // 路由保留订阅与节点，页面重新挂载时只读取上次结果，探测由按钮触发。
    if (state.ready && route.diagnosisSubject) void run('restoreNodeDiagnosis', route.diagnosisSubject);
  }, [route.diagnosisSubject, state.ready, run]);
  useEffect(() => {
    if (state.notice && state.noticeLevel !== 'warning') setToast({message: state.notice, id: Date.now()});
  }, [state.notice, state.noticeLevel]);
  useEffect(() => {if (!toast) return; const timer = setTimeout(() => setToast(undefined), 5000); return () => clearTimeout(timer);}, [toast]);
  useEffect(() => {
    // 能力声明被移除或订阅删除时收起入口；Account 卸载负责关闭子窗口，不停止代理。
    if (state.ready && isAccountPage(page) && !(page === 'account' ? hasAccount : hasFBoard)) setRoute({page: 'profiles'});
  }, [page, state.ready, hasAccount, hasFBoard]);
  useEffect(() => {
    if (!state.ready) return;
    if (page === 'general' || page === 'advanced') void run('loadSettings');
    if (page === 'general' && desktop) void run('loadStartup');
    if (page === 'resources') void run('loadResources');
    if (page === 'dns') void run('loadDnsRecords');
    if (page === 'logs') void run('loadLogs');
  }, [page, state.ready, run, desktop]);
  useEffect(() => {
    if (state.ready && showingNodes && AppState.currentState !== 'inactive' && AppState.currentState !== 'background') {
      void client.command('checkAutomaticDelay');
    }
  }, [client, state.ready, showingNodes]);
  useEffect(() => {
    let previous = AppState.currentState;
    let resumedFromBackground = previous === 'background';
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'background') resumedFromBackground = true;
      if (Platform.OS !== 'windows' && Platform.OS !== 'web' && (next === 'active' || next === 'background')) {
        void client.command('setViewActivity', {visible: next === 'active'});
      }
      // 从 Dock 恢复时窗口大小可能没变，也需要同步原生窗口状态。
      if (Platform.OS === 'macos' && next === 'active' && previous !== 'active') void run('window.state');
      if (next === 'active' && previous !== 'active' && client.getState().ready) {
        void run('checkProfileUpdates');
        // 暂时失焦（如展开通知中心）没有离开节点页。桌面窗口另有实际隐藏/恢复事件。
        if (resumedFromBackground && (!desktop || showingNodes)) void client.command('checkAutomaticDelay');
        // 桌面端仅响应宿主的真实窗口恢复事件，避免切换焦点或一次恢复触发重复检查。
        if (!desktop && (previous === 'inactive' || previous === 'background')) {
          void client.command('checkAppUpdateOnResume');
        }
      }
      if (next !== 'active') {closeMenu(); hideTooltip();}
      if (next === 'active') resumedFromBackground = false;
      previous = next;
    });
    return () => subscription.remove();
  }, [client, run, closeMenu, hideTooltip, desktop, showingNodes]);
  const confirm = useCallback((title: string, message: string, action: () => void) => setDialog({title, message, action}), []);
  const editorLeave = useRef<((after: () => void) => void) | undefined>(undefined);
  const registerEditorLeave = useCallback((guard: (after: () => void) => void) => {
    editorLeave.current = guard;
    return () => {if (editorLeave.current === guard) editorLeave.current = undefined;};
  }, []);
  const navigate = useCallback((next: Page, entityId?: string) => {
    if (!client.getState().ready) return;
    if (next === 'appAccess' && (desktop || Platform.OS !== 'android')) return;
    const change = () => {
      const origin = currentPage.current;
      editorNavigation.cancel();
      currentPage.current = next;
      closeMenu(); hideTooltip(); setManagingServices(false);
      if (next === 'nodeDiagnosis' && entityId) {
        setRoute({page: next, diagnosisSubject: {name: entityId, profileId: client.getState().activeProfileId}});
      } else {
        // 允许 React 在同一轮连续点击中丢弃已经过时的中间页面，保留最后的导航意图。
        const applyRoute = () => setRoute(current => navigateTo(current ?? {page: origin}, next, entityId));
        if (windows && !entityId && !editorLeave.current) React.startTransition(applyRoute);
        else applyRoute();
      }
    };
    // 侧栏与返回按钮共用当前编辑页的离页确认，取消时保留草稿。
    if (guardedEditors.has(currentPage.current) && next !== currentPage.current && editorLeave.current) editorLeave.current(change);
    else change();
  }, [client, closeMenu, desktop, editorNavigation, hideTooltip, windows]);
  const mobileShortcuts = useMobileShortcuts({source: desktop ? undefined : mobileShortcutSource, client, ready: state.ready,
    navigate, notify, run, nodeGroup, setNodeGroup});
  const openProfileDocumentFrom = useCallback((origin: Page, profileId: string, kind: ProfileDocument['kind']) => {
    const validOrigin = kind === 'globalOverride' ? origin === 'routing' : kind === 'scriptOverride' ? origin === 'routingScripts' : origin === 'nodes' || origin === 'profiles';
    if (!validOrigin || currentPage.current !== origin) return;
    void editorNavigation.open(profileId, kind, async () => {
      const ok = await run('viewProfile', {id: profileId, kind});
      return ok ? client.getState().profileDocument : undefined;
    }, () => {
      if (currentPage.current === origin) navigate('profileEditor');
    });
  }, [client, editorNavigation, navigate, run]);
  const openProfileDocument = useCallback((...args: Parameters<UiContextValue['openProfileDocument']>) => openProfileDocumentFrom(page, ...args), [openProfileDocumentFrom, page]);
  const openNodesDocument = useCallback((...args: Parameters<UiContextValue['openProfileDocument']>) => openProfileDocumentFrom('nodes', ...args), [openProfileDocumentFrom]);
  const openProfileAccount = useCallback((profileId: string) => {
    // 用订阅 ID 定位账户；菜单显示以来订阅可能已被删除，或远端已撤销 FBoard 声明。
    if (client.getState().profiles.some(profile => profile.id === profileId && profile.apiType === 'fboard')) {
      navigate('account', profileId);
    }
  }, [client, navigate]);
  const openProxyChainEditor = useCallback((chainId?: string) => navigate('proxyChainEditor', chainId), [navigate]);
  const openRouting = useCallback((entry: RoutingEntry) => {
    const origin = currentPage.current;
    editorNavigation.cancel(); closeMenu(); hideTooltip();
    currentPage.current = 'routing';
    setRoute({page: 'routing', routingEntry: entry, routingOrigin: origin === 'nodes' || origin === 'connections' ? origin : undefined});
  }, [closeMenu, editorNavigation, hideTooltip]);
  const manageServices = useCallback(() => setManagingServices(true), []);
  const dismissServices = useCallback(() => navigate('home'), [navigate]);
  const backFromServices = useCallback(() => {
    if (managingServices) setManagingServices(false);
    else navigate('home');
  }, [managingServices, navigate]);
  const hasProfileDocument = state.hasProfileDocument;
  useEffect(() => {
    if (!hasProfileDocument) setRoute(current => current && afterDocumentClosed(current));
  }, [hasProfileDocument]);
  // 外观与启动页分两次读取。两者都就绪后再首次高亮，避免用默认主题色预先选中首页。
  const selectedNav = state.ready ? tab : undefined;
  // 普通页面的下拉不需要刷新整页上下文。只有编辑器和账户中心的原生窗口需要让出菜单区域。
  const nativeSurfaceBlocked = (page === 'profileEditor' || page === 'account') && (!!visiblePopup || dialogOpen);
  const sharedContext = useMemo(() => ({client, colors, desktop, desktopPlatform, contentWidth, navigate, registerEditorLeave,
    openProfileAccount, openProxyChainEditor, openRouting, run, confirm, notify, showTooltip, hideTooltip, nodeGroup, setNodeGroup}),
  [client, colors, desktop, desktopPlatform, contentWidth, navigate, registerEditorLeave, openProfileAccount, openProxyChainEditor, openRouting, run, confirm, notify, showTooltip, hideTooltip, nodeGroup]);
  const context = useMemo<UiContextValue>(() => ({...sharedContext, page, editorOrigin, accountProfileId, proxyChainId, proxyChainOrigin,
    openProfileDocument, openMenu, nativeSurfaceBlocked, routingEntry}), [sharedContext, page, editorOrigin, accountProfileId, proxyChainId, proxyChainOrigin, openProfileDocument, openMenu, nativeSurfaceBlocked, routingEntry]);
  // 其他页切换和弹出菜单不更新节点页的上下文。节点列表只响应实际的数据、主题、分组和窗口宽度变化。
  const nodesContext = useMemo<UiContextValue>(() => ({...sharedContext, page: 'nodes', openProfileDocument: openNodesDocument, openMenu: openNodesMenu}),
    [sharedContext, openNodesDocument, openNodesMenu]);
  const activeAlert = state.alerts?.[0];
  const dismissAlert = () => {if (activeAlert) void client.command('dismissAlert', {id: activeAlert.id});};
  const hasBack = parentPage !== undefined;
  const keyboard = useKeyboardInset();
  const bottomInset = Math.max(safeInsets?.bottom ?? 0, keyboard.bottom);
  const showMobileNav = !desktop && !keyboard.bottom && !state.storageLoadError && !hasBack && basePage !== 'profileEditor';
  // 外层已避开系统安全区。只给有菜单的页面预留实测高度，列表把这段留白放在可滚动内容末尾。
  const navBottomInset = showMobileNav ? mobileNavHeight : 0;
  const selfScrolling = navigation.selfScrolling || (desktop && basePage === 'home' && homeFitsWindow(contentWidth, height));
  const backFromPage = useCallback(() => {
    if (parentPage && currentPage.current === page) navigate(parentPage);
  }, [page, parentPage, navigate]);
  useEffect(() => {
    if (Platform.OS !== 'android' || page === 'profileEditor') return;
    // 原生 Modal 独立处理系统返回，其他页面按浮动菜单、二级页、主标签的顺序返回。
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (visiblePopup) {closeMenu(); return true;}
      if (drawerOpen) {backFromServices(); return true;}
      if (hasBack) {backFromPage(); return true;}
      if (page !== 'home') {navigate('home'); return true;}
      return false;
    });
    return () => listener.remove();
  }, [page, hasBack, backFromPage, visiblePopup, closeMenu, navigate, drawerOpen, backFromServices]);
  const sidebarItem = (item: NavigationItem) => <SidebarItem key={item.page}
    {...item} active={selectedNav === item.page} colors={colors} navigate={navigate} />;

  return <UiContext.Provider value={context}><UiVisualContext.Provider value={visual}><TextSizeOffsetContext.Provider value={desktop ? DESKTOP_FONT_OFFSET : 0}><WindowDialogHost>
    <View ref={menuHost} onLayout={hostLayout}
      onStartShouldSetResponderCapture={!desktop && tooltip ? () => {hideTooltip(); return false;} : undefined}
      onTouchMove={!desktop && tooltip ? () => hideTooltip() : undefined}
      collapsable={false} testID="nodex-menu-host" {...(Platform.OS === 'macos' ? {mouseDownCanMoveWindow: false} : {})} style={{flex: 1, paddingTop: safeInsets?.top ?? 0, paddingBottom: bottomInset, paddingLeft: safeInsets?.left ?? 0, paddingRight: safeInsets?.right ?? 0}}>
      {keyboard.observer}
      <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
      {/* Windows 合成器会把第一个子层放到父容器的底色下。底色单独作为子层，确保壁纸位于其上。 */}
      <View testID="nodex-base-layer" pointerEvents="none" style={[StyleSheet.absoluteFill, {backgroundColor: colors.background}]} />
      {wallpaper && <WallpaperLayer key={`${wallpaperFit}:${wallpaper.uri}`} uri={wallpaper.uri} fit={wallpaperFit} />}
      {wallpaper && (safeInsets?.top ?? 0) > 0 && <View pointerEvents="none"
        style={{position: 'absolute', top: 0, left: 0, right: 0, height: safeInsets?.top, backgroundColor: colors.card}} />}
      {desktop && desktopPlatform !== 'linux' && <DesktopWindowBar />}
      <EdgeBackArea enabled={state.ready && !dialogOpen && !visiblePopup && (hasBack || drawerOpen || page === 'profileEditor')}
        onBack={drawerOpen ? backFromServices : hasBack ? backFromPage : undefined}>
        <View pointerEvents={drawerOpen ? 'none' : 'auto'} accessibilityElementsHidden={drawerOpen} importantForAccessibility={drawerOpen ? 'no-hide-descendants' : 'auto'} style={{flex: 1, flexDirection: 'row', minHeight: 0}}>
          {desktop && <View style={{width: 72, paddingTop: 10, paddingBottom: 12, backgroundColor: colors.card, borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.divider}}>
            <ScrollView style={{flex: 1}} showsVerticalScrollIndicator={false}>{visibleNav.map(sidebarItem)}</ScrollView>
            {sidebarItem(settingsItem)}
          </View>}
          <View onLayout={contentLayout} style={{flex: 1, minWidth: 0, minHeight: 0}}>
            {basePage !== 'update' && <BackgroundUpdateProgress />}
            <View style={{flex: 1, minHeight: 0}}>
              {/* 访问过的节点页常驻，切页时隐藏并停用交互，返回后保留列表位置。 */}
              {state.ready && (showingNodes || nodesVisited) && <View testID="retained-nodes" pointerEvents={showingNodes ? 'auto' : 'none'}
                accessibilityElementsHidden={!showingNodes} importantForAccessibility={showingNodes ? 'auto' : 'no-hide-descendants'}
                style={[StyleSheet.absoluteFill, {padding: padding - nodeScrollPadding, opacity: showingNodes ? 1 : 0}, !desktop && {paddingBottom: 0}]}>
                <UiContext.Provider value={nodesContext}>
                  <ResidentNodes visible={showingNodes} scrollPadding={nodeScrollPadding} bottomInset={desktop ? 0 : mobileNavHeight} isActive={isNodePageActive} />
                </UiContext.Provider>
              </View>}
              {(!showingNodes || !state.ready) && <View style={[{flex: 1, minHeight: 0}, constrainPage && settingsColumn]}>
                {hasBack && <Row style={[windowsGeneral && settingsColumn, {minHeight: desktop ? 48 : 52, paddingHorizontal: padding, justifyContent: 'space-between'}]}>
                  <Row>
                    <IconButton icon="back" label="返回" onPress={backFromPage} />
                    {navigation.title && <Label size={desktop ? 18 : 21} weight="600">{navigation.title}</Label>}
                  </Row>
                </Row>}
                {/* 启动直接渲染首页，配置恢复前只读。仅存储确实出错时才展示恢复操作。 */}
                {!state.ready && state.storageLoadError ? <View style={{flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingHorizontal: 24}}>
                  <Label weight="600">暂时无法加载本地配置</Label>
                  <Label muted style={{textAlign: 'center'}}>{state.storageLoadError}</Label>
                  <Label muted style={{textAlign: 'center'}}>原配置已保留。请确认设备已解锁、存储空间充足，然后点击「重新读取」。</Label>
                  <Button title="重新读取" onPress={() => {void client.initialize().catch(error => notify(error instanceof Error ? error.message : '初始化失败。'));}} />
                </View> : <PageSurface pointerEvents={state.ready ? 'auto' : 'none'} accessibilityElementsHidden={!state.ready}
                    importantForAccessibility={state.ready ? 'auto' : 'no-hide-descendants'}
                    style={{flex: 1, minHeight: 0, opacity: windows ? 1 : pageOpacity}}>
                  {selfScrolling ? <View style={{flex: 1, minHeight: 0, padding, paddingBottom: padding + navBottomInset}}>
                    <Screen page={basePage} />
                  </View> : <FormScrollView key={windowsFreeScroll ? basePage : 'page'} snapToStart={windowsFreeScroll ? false : undefined}
                      snapToEnd={windowsFreeScroll ? false : undefined} onScrollBeginDrag={!desktop && tooltip ? () => hideTooltip() : undefined}
                      style={{flex: 1}} contentContainerStyle={{...windowsGeneral && settingsColumn, padding, paddingBottom: 24 + navBottomInset}}
                      scrollIndicatorInsets={navBottomInset ? {bottom: navBottomInset} : undefined} keyboardShouldPersistTaps="handled">
                    {basePage === 'mobileShortcuts' ? <MobileShortcutsScreen {...mobileShortcuts} /> : <Screen page={basePage} profileDraft={route.profileDraft} />}
                  </FormScrollView>}
                </PageSurface>}
              </View>}
            </View>
            {showMobileNav && <MobileNavBar items={mobileNav} activePage={selectedNav} colors={colors} surfaceOpacity={surfaceOpacity} navigate={navigate} onLayout={measureMobileNav} />}
          </View>
        </View>
        {drawerOpen && <ServiceDrawer managing={managingServices} onManage={manageServices} onBack={backFromServices} onDismiss={dismissServices} />}
      </EdgeBackArea>
      {visiblePopup && <AnchoredMenu popup={visiblePopup} desktop={desktop} colors={colors} close={closeMenu} />}
      {/* 悬浮菜单高度随字体变化，提示要留在菜单和系统安全区上方。 */}
      {toast && <View pointerEvents="box-none" style={{position: 'absolute',
        bottom: desktop ? 22 : bottomInset + (showMobileNav ? mobileNavHeight + 8 : 16),
        left: desktop ? 90 : 16, right: 16, alignItems: 'center', zIndex: 20}}>
         <View accessibilityRole="alert" style={{maxWidth: 640, width: '100%', paddingVertical: 12, paddingLeft: 16, paddingRight: 8, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.raised, flexDirection: 'row', alignItems: 'center', gap: 8}}>
          <Label size={12} lines={4} style={{flex: 1}}>{toast.message}</Label><IconButton icon="close" label="关闭提示" onPress={() => setToast(undefined)} />
        </View>
      </View>}
      {tooltip && !dialogOpen && !visiblePopup && <TooltipBubble key={`${tooltip.id}:${tooltip.message}`}
        message={tooltip.message} anchor={tooltip.anchor} host={tooltip.host} />}
      {dialog && (!activeAlert || desktop) && <Overlay key={dialog.title + dialog.message} title={dialog.title} priority="confirm"
        close={() => setDialog(undefined)}
        footer={<><Button title="取消" secondary onPress={() => setDialog(undefined)} />
          <Button title="确认" onPress={() => {const action = dialog.action; setDialog(undefined); action();}} /></>}>
        <Label size={14}>{dialog.message}</Label>
      </Overlay>}
      {activeAlert && <Overlay key={activeAlert.id} title={activeAlert.action ? '启用 Nodex VPN' : activeAlert.level === 'error' ? '操作失败' : '警告'} priority="alert" close={dismissAlert}
        footer={activeAlert.action
          ? <><Button title="稍后" secondary onPress={dismissAlert} /><Button title={activeAlert.action === 'retryIosVpnPermission' ? '重新请求授权' : '打开系统设置'} onPress={() => {
              const action = activeAlert.action!;
              dismissAlert(); void run(action === 'retryIosVpnPermission' ? 'start' : action);
            }} /></>
          : <Button title="确定" onPress={dismissAlert} />}>
        <Label size={14}>{activeAlert.message}</Label>
      </Overlay>}
    </View>
  </WindowDialogHost></TextSizeOffsetContext.Provider></UiVisualContext.Provider></UiContext.Provider>;
}
