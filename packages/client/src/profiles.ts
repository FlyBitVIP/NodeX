import {CLIENT_LIMITS, DEFAULT_PROFILE_UPDATE_HOURS, type SubscriptionProfile} from '@nodex/contracts';
import {ClientError, requiredText, safeWebUrl} from './native';

/** 订阅更新间隔以整小时计，0 表示关闭自动更新。 */
export function autoUpdateHours(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > CLIENT_LIMITS.profileUpdateHours) throw new ClientError(`自动更新间隔需为 0～${CLIENT_LIMITS.profileUpdateHours} 的整数小时，0 表示关闭`, 'INVALID_INPUT');
  return Number(value);
}

/** 更新间隔为 0 表示关闭自动更新，显式开关独立于间隔保存。 */
export function profileUpdateSettings(profile: Partial<SubscriptionProfile>): {autoUpdateEnabled: boolean; autoUpdateHours: number} {
  const validHours = Number.isInteger(profile.autoUpdateHours) && Number(profile.autoUpdateHours) > 0 && Number(profile.autoUpdateHours) <= CLIENT_LIMITS.profileUpdateHours;
  return {
    autoUpdateEnabled: !!profile.url && (typeof profile.autoUpdateEnabled === 'boolean' ? profile.autoUpdateEnabled : profile.autoUpdateHours !== 0),
    autoUpdateHours: validHours ? Number(profile.autoUpdateHours) : DEFAULT_PROFILE_UPDATE_HOURS,
  };
}

/** 名称来源缺省时，除占位名外均视为用户指定，自动更新不会覆盖。 */
export function keepProfileName(profile: SubscriptionProfile): boolean {
  return profile.nameEdited ?? (!!profile.name.trim() && profile.name !== '新订阅');
}

export function editProfileMetadata(profile: SubscriptionProfile, input: Record<string, unknown>): SubscriptionProfile {
  const name = requiredText(input.name ?? profile.name, '订阅名称');
  if (name.length > CLIENT_LIMITS.profileNameLength) throw new ClientError(`订阅名称不能超过 ${CLIENT_LIMITS.profileNameLength} 字符`, 'INVALID_INPUT');
  let url = profile.url;
  if (Object.prototype.hasOwnProperty.call(input, 'url')) {
    if (profile.kind === 'file' && (input.url === '' || input.url === undefined)) url = undefined;
    // 编辑表单会原样带回已授权的 HTTP 来源。授权仅限原地址，改域名或路径仍要重新确认。
    else url = safeWebUrl(input.url, input.allowHttp === true || !!profile.url && input.url === profile.url);
  }
  const settings = profileUpdateSettings(profile);
  if (input.autoUpdateEnabled !== undefined && typeof input.autoUpdateEnabled !== 'boolean') throw new ClientError('自动更新开关值无效', 'INVALID_INPUT');
  const suppliedHours = input.autoUpdateHours === undefined ? settings.autoUpdateHours : autoUpdateHours(input.autoUpdateHours);
  const enabled = input.autoUpdateEnabled === undefined ? suppliedHours === 0 ? false : settings.autoUpdateEnabled : input.autoUpdateEnabled === true;
  if (enabled && !url) throw new ClientError('本地文件没有可自动更新的网址，请先填写订阅网址', 'INVALID_INPUT');
  // 仅修改网址或更新间隔时，名称来源保持不变。
  return {...profile, name, ...(name !== profile.name && {nameEdited: true}), url, ...(url !== profile.url ? {apiType: undefined, apiUrl: undefined, homepage: undefined} : {}),
    autoUpdateEnabled: enabled, autoUpdateHours: suppliedHours || DEFAULT_PROFILE_UPDATE_HOURS, kind: profile.kind === 'file' && url ? 'subscription' : profile.kind};
}

/** 检查间隔从实际检查时间起算，失败也计时以限制重试频率。 */
export function profileUpdateDue(profile: SubscriptionProfile, now: number): boolean {
  const {autoUpdateEnabled: enabled, autoUpdateHours: hours} = profileUpdateSettings(profile);
  if (!enabled || !profile.url) return false;
  const checked = Date.parse(profile.lastCheckAt || profile.updatedAt || profile.createdAt);
  return !Number.isFinite(checked) || now - checked >= hours * 3600000;
}
