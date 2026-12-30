import type {ProfileDocument} from '@nodex/contracts';
import type {Page} from './context';
import type {RoutingEntry} from './routing-flow';

export type EditorOrigin = 'nodes' | 'profiles' | 'routing' | 'routingScripts';
const editorBackLabels: Record<EditorOrigin, string> = {nodes: '返回节点', profiles: '返回订阅', routing: '返回规则', routingScripts: '返回脚本覆写'};
const editorDocumentTitles: Record<ProfileDocument['kind'], string> = {
  create: '自定义订阅',
  raw: '原始订阅（只读）',
  override: '自定义覆写',
  final: '编辑配置',
  globalOverride: '全局覆写',
  scriptOverride: '脚本覆写',
};

export interface PageRoute {
  page: Page;
  profileDraft?: string;
  diagnosisSubject?: {name: string; profileId?: string};
  editorOrigin?: EditorOrigin;
  accountProfileId?: string;
  proxyChainId?: string;
  proxyChainOrigin?: 'nodes' | 'proxyChains';
  routingEntry?: RoutingEntry;
  routingOrigin?: 'nodes' | 'connections';
}

/** 文档保存、校验和原生控件重载都可能再次打开同一页面。只在进入时记录来源。 */
export function navigateTo(route: PageRoute, page: Page, entityId?: string): PageRoute {
  if (page === 'proxyChainEditor') {
    if (route.page === page && entityId === route.proxyChainId) return route;
    return {page, proxyChainId: entityId, proxyChainOrigin: route.proxyChainOrigin ?? (route.page === 'nodes' ? 'nodes' : 'proxyChains')};
  }
  if (route.page === page && (page !== 'account' || !entityId || entityId === route.accountProfileId)) return route;
  if (page === 'profileEditor') {
    const editorOrigin = route.page === 'nodes' || route.page === 'routing' || route.page === 'routingScripts' ? route.page : 'profiles';
    return {page, editorOrigin};
  }
  if (page === 'account' && entityId) return {page, accountProfileId: entityId};
  return {page};
}

export function afterDocumentClosed(route: PageRoute): PageRoute {
  return route.page === 'profileEditor' ? {page: route.editorOrigin ?? 'profiles'} : route;
}

export function editorBackLabel(origin?: EditorOrigin) {
  return editorBackLabels[origin ?? 'profiles'];
}

export function editorDocumentTitle(kind: ProfileDocument['kind']) {
  return editorDocumentTitles[kind];
}

/** 切页、同页再次打开都会作废旧读取；迟到的回调不操作当前编辑器。 */
export function createEditorNavigation() {
  let revision = 0;
  return {
    cancel() {++revision;},
    async open(profileId: string, kind: ProfileDocument['kind'], load: () => Promise<ProfileDocument | undefined>, enter: () => void) {
      const request = ++revision;
      const loaded = await load();
      if (request === revision && loaded?.profileId === profileId && loaded.kind === kind) enter();
    },
  };
}
