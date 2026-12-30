import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const shared = '../../mobile/ios/SharedApple/';

test('Mac 独立版从登录钥匙串派生调试密钥，iOS 的调试访问组仍只属于主应用', async () => {
  const [info, host, controller, mobile, mobileInfo, mobileTunnel] = await Promise.all([
    read('../macos/Nodex-macOS/Info.plist'),
    read(shared + 'NodexShared.swift'),
    read(shared + 'NodexVPN.swift'),
    read(shared + 'Host.entitlements'),
    read('../../mobile/ios/Nodex/Info.plist'),
    read('../../mobile/ios/PacketTunnel/PacketTunnel.entitlements'),
  ]);
  const privateGroup = '$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)';
  assert.doesNotMatch(info, /NodexMitmKeychainGroup|NodexAppGroup|NodexProviderBundleIdentifier/);
  assert.match(host, /func desktopMitmKey\(\)[\s\S]*localCheckSecret[\s\S]*HKDF<SHA256>\.deriveKey/);
  assert.match(controller, /#if os\(macOS\) && NODEX_STANDALONE_TUN\s+let key = try NodexSecureStore\.desktopMitmKey\(\)/);
  assert.ok(mobileInfo.includes('<key>NodexMitmKeychainGroup</key>'));
  for (const file of [mobile, mobileInfo]) assert.ok(file.includes('<string>' + privateGroup + '</string>'));
  assert.ok(!mobileTunnel.includes(privateGroup));
});

test('调试 RPC 只从苹果主应用发送给本地宿主，内部密钥操作不暴露给 RN 或 VPN', async () => {
  const [bridge, controller, tunnel] = await Promise.all([
    read(shared + 'NodexBridge.swift'),
    read(shared + 'NodexVPN.swift'),
    read('../../mobile/ios/PacketTunnel/PacketTunnelProvider.swift'),
  ]);
  const publicMethods = ['mitm.get', 'mitm.configure', 'mitm.certificate', 'mitm.set', 'mitm.records', 'mitm.clear'];
  const localDispatch = bridge.match(/case "mitm\.get"[^:]+:[^#]+/)?.[0] ?? '';
  assert.deepEqual(localDispatch.match(/"mitm\.[a-z]+"/g)?.map(method => JSON.parse(method)), publicMethods);
  assert.match(localDispatch, /vpn\.localMitm\(method, payload\)/);
  assert.doesNotMatch(bridge, /"mitm\.key\.setup"/);
  assert.doesNotMatch(tunnel, /"mitm\./);
  const local = controller.slice(controller.indexOf('func localMitm('), controller.indexOf('func request('));
  assert.match(local, /management\.async[\s\S]*runtime\.initialize\(role: "validation"\)[\s\S]*host\.invoke/);
  assert.doesNotMatch(local, /request\(|loadManager\(/);
  assert.match(controller, /if usesPrivateKey && !keyInstalled[\s\S]*keychainSecret\([\s\S]*mitm\.key\.setup[\s\S]*keyInstalled = true/);
});

test('iOS 证书导出只分享指纹验证后的公开根证书描述文件', async () => {
  const [bridge, exporter] = await Promise.all([
    read(shared + 'NodexBridge.swift'),
    read(shared + 'NodexMitmExport.swift'),
  ]);
  const exportCase = bridge.indexOf('case "mitm.export":');
  const iosStart = bridge.lastIndexOf('#if os(iOS)', exportCase);
  const iosEnd = bridge.indexOf('#endif', iosStart);
  assert.ok(iosStart >= 0 && exportCase > iosStart && exportCase < iosEnd);
  const exportDispatch = bridge.slice(exportCase, iosEnd);
  assert.match(exportDispatch, /payload\.isEmpty[\s\S]*localMitm\("mitm\.get", \[:\]\)[\s\S]*localMitm\("mitm\.certificate", \[:\]\)/);
  assert.match(exportDispatch, /NodexMitmExport\.share\(certificate\)/);
  assert.match(exporter, /SHA256\.hash\(data: der\)[\s\S]*== fingerprint/);
  assert.match(exporter, /"PayloadType": "com\.apple\.security\.root"[\s\S]*"PayloadContent": der/);
  assert.match(exporter, /"PayloadContent": \[rootCertificate\]/);
  assert.match(exporter, /UIActivityViewController\(activityItems: \[file\]/);
  assert.doesNotMatch(exporter, /mobiledevice\.passwordpolicy|com\.apple\.vpn|beginBackgroundTask|PRIVATE KEY/);
});
