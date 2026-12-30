import assert from 'node:assert/strict';
import test from 'node:test';
import {pageNavigation, visibleNavigation} from '../src/page-navigation';

test('桌面工具页独立显示，手机从设置进入时保留二级页标题和返回入口', () => {
  const mobile = visibleNavigation(false, false).map(item => item.page);
  const desktop = visibleNavigation(true, true).map(item => item.page);
  assert.deepEqual(mobile, ['home', 'nodes', 'profiles']);
  assert.deepEqual(desktop, ['home', 'nodes', 'profiles', 'routing', 'connections', 'logs', 'statistics', 'account']);
  for (const page of ['routing', 'connections', 'logs', 'statistics'] as const) {
    assert.equal(pageNavigation({page}, true).parent, undefined);
    const detail = pageNavigation({page}, false);
    assert.equal(detail.parent, 'settings');
    assert.ok(detail.title);
    assert.equal(detail.selfScrolling, true);
  }
});

test('高亮所属标签与返回来源独立，服务抽屉和文档编辑页自行处理返回', () => {
  for (const desktop of [false, true]) {
    const routing = pageNavigation({page: 'routing', routingOrigin: 'connections'}, desktop);
    assert.equal(routing.tab, 'routing');
    assert.equal(routing.parent, 'connections');
    const chain = pageNavigation({page: 'proxyChainEditor', proxyChainOrigin: 'proxyChains'}, desktop);
    assert.equal(chain.tab, 'nodes');
    assert.equal(chain.parent, 'proxyChains');
    const doc = pageNavigation({page: 'profileEditor', editorOrigin: 'routingScripts'}, desktop);
    assert.equal(doc.tab, 'routing');
    assert.equal(doc.parent, undefined);
    const drawer = pageNavigation({page: 'services'}, desktop);
    assert.equal(drawer.basePage, 'home');
    assert.equal(drawer.parent, undefined);
  }
});
