import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const host = '../macos/Nodex-macOS/';

test('Mac 独立版透传网络开关和停止时的能力，iOS 不暴露桌面控制', async () => {
  const [controller, bridge] = await Promise.all([
    read(host + 'NodexDesktopController.swift'),
    read('../../mobile/ios/SharedApple/NodexBridge.swift'),
  ]);
  assert.doesNotMatch(controller, /parameters\["tun"\]\s*=|"(?:tun|systemProxy)"\s*:\s*false/);
  const section = bridge.match(/#if os\(macOS\) && NODEX_STANDALONE_TUN\s+case "core\.systemProxy"([\s\S]*?)#else([\s\S]*?)#endif/);
  assert.ok(section);
  assert.match(section[1], /"core\.tun", "core\.desktopResume": return try await vpn\.request/);
  assert.match(section[2], /UNSUPPORTED_CAPABILITY/);
  assert.doesNotMatch(bridge, /"core\.desktopExit"/);
});

test('菜单栏与快捷键退出均由宿主保存开关状态，避免提前停核覆盖退出快照', async () => {
  const [menu, app, controller] = await Promise.all([
    read(host + 'NodexMenuBarActions.swift'), read(host + 'AppDelegate.swift'), read(host + 'NodexDesktopController.swift'),
  ]);
  assert.doesNotMatch(menu, /NodexVPNController\.shared\.stop\(/);
  assert.match(menu, /NSApp\.terminate\(nil\)/);
  assert.match(app, /applicationShouldTerminate[\s\S]*?NodexVPNController\.shared\.shutdown\(\)/);
  assert.match(controller, /func shutdown\(\) throws[\s\S]*?runtime\.invoke\("core\.desktopExit"\)/);
});
