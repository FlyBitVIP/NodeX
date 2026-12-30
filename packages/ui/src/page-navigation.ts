import type {Page} from './context';
import type {IconName} from './icons';
import type {PageRoute} from './profile-route';

export interface NavigationItem {
  page: Page;
  title: string;
  icon: IconName;
}

const mainItems: NavigationItem[] = [
  {page: 'home', title: '首页', icon: 'home'},
  {page: 'nodes', title: '节点', icon: 'nodes'},
  {page: 'profiles', title: '订阅', icon: 'profiles'},
  {page: 'routing', title: '规则', icon: 'ruleMode'},
  {page: 'connections', title: '连接', icon: 'activity'},
  {page: 'logs', title: '日志', icon: 'logs'},
  {page: 'statistics', title: '统计', icon: 'outbound'},
  {page: 'account', title: '我的', icon: 'user'},
];
export const settingsItem: NavigationItem = {page: 'settings', title: '设置', icon: 'settings'};

// 桌面侧栏的独立页面在手机上由设置页进入，并提供返回按钮。
const desktopTabs = new Set<Page>(['routing', 'connections', 'logs', 'statistics']);

export function visibleNavigation(desktop: boolean, hasAccount: boolean) {
  return mainItems.filter(({page}) => (hasAccount || page !== 'account') && (desktop || !desktopTabs.has(page)));
}

const accountDetails = new Set<Page>(['plans', 'orders', 'announcements', 'tutorials', 'tickets']);
const settingsDetails = new Set<Page>([
  'general', 'advanced', 'about', 'resources', 'dns', 'appearance', 'update', 'mitm', 'configBackup', 'appAccess',
]);
const profileImports = new Set<Page>(['addProfileLink', 'addProfileFile']);
const proxyChains = new Set<Page>(['proxyChains', 'proxyChainEditor']);
const routingScripts = new Set<Page>(['routingScripts', 'routingScriptHelp']);

export function isAccountPage(page: Page) {
  return page === 'account' || accountDetails.has(page);
}

// 列表和编辑器自行处理滚动与键盘避让，外层再套滚动容器会干扰虚拟列表或原生子窗口。
const selfScrolling = new Set<Page>([
  'connections', 'logs', 'dns', 'advanced', 'profileEditor', 'account', 'routing', 'routingScripts',
  'statistics', 'appAccess', 'nodeDiagnosis', ...proxyChains,
]);
export const guardedEditors: ReadonlySet<Page> = new Set<Page>(['profileEditor', 'routing', 'routingScripts', ...proxyChains]);

const titles: Partial<Record<Page, string>> = {
  routing: '规则', connections: '连接', logs: '日志', statistics: '统计', routingScripts: '脚本覆写', routingScriptHelp: '脚本编写帮助',
  proxyChains: '链式代理', proxyChainEditor: '链式代理配置', nodeDiagnosis: '节点诊断', mobileShortcuts: '快捷操作',
  plans: '套餐', orders: '订单', announcements: '公告', tutorials: '知识库', tickets: '工单',
  general: '常规', advanced: '覆写', resources: '资源', about: '关于 Nodex', appearance: '外观', update: '在线更新',
  dns: 'DNS 查询', mitm: 'MitM', configBackup: '导入与导出', appAccess: '应用访问控制',
  addProfileLink: '链接订阅', addProfileFile: '文件订阅',
};

/** 常规子页高亮所属主标签，点击返回也回到此标签。多级子页和跨页快捷入口单独处理。 */
function parentTab(page: Page): Page | undefined {
  if (profileImports.has(page)) return 'profiles';
  if (routingScripts.has(page)) return 'routing';
  if (page === 'nodeDiagnosis' || proxyChains.has(page)) return 'nodes';
  if (accountDetails.has(page)) return 'account';
  if (settingsDetails.has(page)) return 'settings';
  return undefined;
}

/** 只处理通用返回按钮。服务抽屉与文档编辑器各自负责返回和离页确认。 */
function backTarget({page, routingOrigin, proxyChainOrigin}: PageRoute, desktop: boolean): Page | undefined {
  if (page === 'routing' && routingOrigin) return routingOrigin;
  if (!desktop && desktopTabs.has(page)) return 'settings';
  if (page === 'mobileShortcuts') return 'home';
  if (page === 'proxyChainEditor') return proxyChainOrigin ?? 'proxyChains';
  if (page === 'routingScriptHelp') return 'routingScripts';
  return parentTab(page);
}

export function pageNavigation(route: PageRoute, desktop: boolean) {
  // 服务抽屉覆盖在首页上，底层页面的布局和活动状态仍按首页处理。
  const page = route.page === 'services' ? 'home' : route.page;
  const source = page === 'profileEditor' ? route.editorOrigin ?? 'profiles' : page;
  const showTitle = !desktop || routingScripts.has(page) || settingsDetails.has(page) || profileImports.has(page) || proxyChains.has(page);
  return {
    basePage: page,
    tab: parentTab(source) ?? source,
    parent: backTarget(route, desktop),
    title: showTitle ? titles[page] : undefined,
    settings: page === 'settings' || settingsDetails.has(page),
    selfScrolling: selfScrolling.has(page),
  };
}
