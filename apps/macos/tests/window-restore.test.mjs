import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const host = '../macos/Nodex-macOS/';

test('只监听主窗口实际隐藏、最小化与 Cmd+H，首次显示和普通切焦不算恢复', async () => {
  const menu = await read(host + 'NodexMenuBarActions.swift');
  for (const notification of ['didHide', 'didUnhide', 'didMiniaturize', 'didDeminiaturize', 'didChangeOcclusionState']) {
    assert.ok(menu.includes(notification + 'Notification'));
  }
  assert.match(menu, /source !== NodexWindowPlacement\.mainWindow/);
  assert.match(menu, /let visible = window\.isVisible && !window\.isMiniaturized && !NSApp\.isHidden/);
  assert.match(menu, /guard let previous = mainWindowVisible else \{[^}]*if visible \|\| NSApp.isHidden \|\| window.isMiniaturized \{ mainWindowVisible = visible \}\s+return/);
  assert.match(await read('../../mobile/ios/SharedApple/NodexBridge.swift'), /case "window.close":\s+window.orderOut\(nil\)[^}]+NodexMenuState.shared.syncWindowVisibility\(\)/);
  assert.match(menu, /guard previous != visible else \{ return \}\s+mainWindowVisible = visible\s+NotificationCenter/);
  assert.match(menu, /shared\.syncWindowVisibility\(\)[\s\S]*?makeKeyAndOrderFront\(nil\)\s+shared\.syncWindowVisibility\(\)/);
});

test('Mac 窗口通知接入共享桌面恢复入口，订阅重装不会重复注册', async () => {
  const [menu, bridge, app] = await Promise.all([
    read(host + 'NodexMenuBarActions.swift'), read(host + 'NodexMacTray.m'), read('../App.tsx'),
  ]);
  for (const event of ['WindowHidden', 'WindowRestored']) {
    assert.ok(menu.includes('"Nodex' + event + '"'));
    assert.ok(bridge.includes('@"Nodex' + event + '"'));
    assert.ok(app.includes("on" + event + ": handler => events.addListener('Nodex" + event + "', handler)"));
  }
  assert.match(bridge, /setWindowRestoreEvents:\(BOOL\)enabled[\s\S]*?removeObserver:self name:name object:nil[\s\S]*?if \(enabled\).*addObserver:self/);
  assert.match(app, /native\.setWindowRestoreEvents\(enabled\)/);
  assert.match(app, /<DesktopTrayApp getBridge=\{getBridge\}/);
  assert.doesNotMatch(app, /checkAppUpdateOnResume/);
});
