import {DEFAULT_APPEARANCE, type AppearancePreferences} from '@nodex/contracts';
import {ClientError, record} from './native';

export {DEFAULT_APPEARANCE};
const linuxBackground = /^nodex-app:\/\/desktop\/background\/background-[\da-f-]{36}\.(?:png|jpg|webp)$/;

/** 外观独立于内核配置和启动指纹，背景图仅引用宿主管理的目录。 */
export function appearancePreferences(value: unknown): AppearancePreferences {
  if (value === undefined || value === null) return {...DEFAULT_APPEARANCE};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ClientError('外观设置必须是对象', 'INVALID_APPEARANCE');
  const input = record(value);
  if (Object.keys(input).some(key => !['accentColor', 'background', 'backgroundFit', 'backgroundOpacity'].includes(key))) throw new ClientError('外观设置包含未知字段', 'INVALID_APPEARANCE');
  if (input.backgroundOpacity !== undefined && typeof input.backgroundOpacity !== 'number') throw new ClientError('组件透明度无效', 'INVALID_APPEARANCE');
  const result: AppearancePreferences = {backgroundOpacity: input.backgroundOpacity === undefined ? DEFAULT_APPEARANCE.backgroundOpacity : Number(input.backgroundOpacity)};
  if (!Number.isFinite(result.backgroundOpacity) || result.backgroundOpacity < 0 || result.backgroundOpacity > 1) throw new ClientError('组件透明度无效', 'INVALID_APPEARANCE');
  const {backgroundFit} = input;
  if (backgroundFit !== undefined) {
    if (backgroundFit !== 'cover' && backgroundFit !== 'contain' && backgroundFit !== 'stretch' && backgroundFit !== 'repeat') {
      throw new ClientError('背景图片铺设方式无效', 'INVALID_APPEARANCE');
    }
    result.backgroundFit = backgroundFit;
  }
  if (input.accentColor !== undefined && input.accentColor !== null) {
    if (typeof input.accentColor !== 'string' || !/^#[\da-f]{6}$/i.test(input.accentColor)) throw new ClientError('主题色请输入六位十六进制颜色', 'INVALID_APPEARANCE');
    result.accentColor = input.accentColor.toUpperCase();
  }
  if (input.background !== undefined && input.background !== null) {
    const image = record(input.background);
    if (typeof image.uri !== 'string' || image.uri.length > 4096 || /[\r\n\0]/.test(image.uri)
      || (!/^file:\/\//i.test(image.uri) && !linuxBackground.test(image.uri))) {
      throw new ClientError('背景图片不是有效本地图片', 'INVALID_APPEARANCE');
    }
    result.background = {uri: image.uri, ...(typeof image.name === 'string' ? {name: image.name.slice(0, 200)} : {})};
  }
  return result;
}
