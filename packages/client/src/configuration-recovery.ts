import {ClientError, errorText, nativeCaller, record} from './native';
import {unwrapPreferenceStorage} from './preferences';

const unreadableState = new Set(['STORAGE_CORRUPT', 'STORAGE_DECRYPT_FAILED', 'STORAGE_KEY_UNAVAILABLE', 'STORAGE_TOO_LARGE']);
const isUnreadable = (error: unknown): error is ClientError => error instanceof ClientError && unreadableState.has(error.code);

interface Recovery {
  replacement: (saved: unknown) => unknown;
  restoreAppleBackup?: boolean;
  incompatibleCodes: readonly string[];
  recovered: (path: string, error: ClientError) => void;
}

/** 确认状态无法读取或迁移后才允许原生备份。暂时失去文件权限或加密服务不可用时，保留原配置供重试。 */
export async function readConfiguration<T>(call: ReturnType<typeof nativeCaller>, key: string,
  decode: (value: unknown) => T, recovery?: Recovery): Promise<T | undefined> {
  const read = async () => unwrapPreferenceStorage(await call<unknown>('storage.get', {
    key, ...(recovery?.restoreAppleBackup && {recoveryDefault: recovery.replacement(undefined)}),
  }));
  let saved: unknown;
  let failure: ClientError;
  try {
    try {saved = await read();}
    catch (error) {
      if (!recovery || !isUnreadable(error)) throw error;
      // 密钥服务可能短暂返回认证错误，连续两次读取失败后交由宿主处理。
      saved = await read();
    }
    if (saved === undefined && recovery) throw new ClientError('系统未返回配置文件状态', 'NATIVE_RESPONSE');
    if (saved === null || saved === undefined) return undefined;
    return decode(saved);
  } catch (error) {
    if (!recovery || !(isUnreadable(error) || error instanceof ClientError && recovery.incompatibleCodes.includes(error.code))) throw error;
    failure = error;
  }
  const replacement = recovery.replacement(saved);
  const defaults = decode(replacement);
  try {
    const result = record(await call('storage.recover', {key, value: replacement}));
    if (typeof result.backupPath !== 'string' || !result.backupPath.trim()) {
      throw new ClientError('系统未确认备份位置', 'STORAGE_RECOVERY_RESPONSE');
    }
    recovery.recovered(result.backupPath, failure);
    return defaults;
  } catch (error) {
    throw new ClientError(`无法完成旧配置的备份与恢复。${errorText(error)}`, 'STORAGE_RECOVERY_FAILED');
  }
}
