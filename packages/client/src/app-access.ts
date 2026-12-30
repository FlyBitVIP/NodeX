import type {AppAccessApp, AppAccessPolicy} from '@nodex/contracts';
import {ClientError, record} from './native';

function validPackageName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(value);
}

export function appAccessPolicy(value: unknown, input = false): AppAccessPolicy {
  const {mode, allow, deny} = record(value);
  if ((mode !== 'all' && mode !== 'allow' && mode !== 'deny')
      || !Array.isArray(allow) || !allow.every(validPackageName)
      || !Array.isArray(deny) || !deny.every(validPackageName)) {
    throw new ClientError('应用访问控制设置格式无效。', input ? 'INVALID_INPUT' : 'NATIVE_RESPONSE');
  }
  if (input && mode === 'allow' && allow.length === 0) {
    throw new ClientError('请至少选择一个要通过 VPN 的应用。', 'INVALID_INPUT');
  }
  return {mode, allow: [...new Set(allow)], deny: [...new Set(deny)]};
}

export function appAccessApps(value: unknown): AppAccessApp[] {
  const {apps} = record(value);
  if (!Array.isArray(apps)) throw new ClientError('系统未返回应用列表。', 'NATIVE_RESPONSE');
  const byPackage = new Map<string, AppAccessApp>();
  for (const item of apps) {
    const {packageName, name, icon, system} = record(item);
    if (!validPackageName(packageName) || typeof name !== 'string' || typeof system !== 'boolean') {
      throw new ClientError('系统返回的应用信息格式无效。', 'NATIVE_RESPONSE');
    }
    // 图标来自本机包管理器，仅接受桥接层生成的图片数据。
    byPackage.set(packageName, {packageName, name: name.trim() || packageName, system,
      icon: typeof icon === 'string' && icon.startsWith('data:image/png;base64,') ? icon : undefined});
  }
  return [...byPackage.values()];
}
