import {accentText, darkAccentFill, onAccent} from './color';
import surfaces from './surfaces.json';
export interface Colors {
  dark: boolean;
  background: string; card: string; raised: string; opaqueCard: string; opaqueRaised: string;
  // 普通描边和分隔线以底色为主，表单与开关保留更明显的轮廓。
  border: string; divider: string; controlBorder: string; accentBorder: string; focusBorder: string;
  text: string; muted: string; accent: string; accentText: string;
  accentFill: string; accentFillText: string; accentFillMuted: string;
  onAccent: string; positive: string; negative: string; warning: string;
}

/** PC 使用蓝色操作色；移动端保持中性黑灰，仅用暖橙标识当前项。 */
export function defaultAccentColor(desktop: boolean): string {
  return desktop ? '#2F80FF' : '#F28A45';
}

export function colorsFor(dark: boolean, desktop: boolean, customAccent?: string, surfaceOpacity = 1): Colors {
  const accent = customAccent && /^#[\da-f]{6}$/i.test(customAccent) ? customAccent.toUpperCase() : defaultAccentColor(desktop);
  const surface = dark ? surfaces.dark : surfaces.light;
  const {text, muted} = surface;
  const accentInk = onAccent(accent);
  const accentForeground = accentText(accent, dark);
  // 组件底色和描边共用透明度，前景颜色保持完整，避免文字、图标和按钮一起变淡。
  const alpha = surfaceOpacity === 1 ? '' : Math.round(surfaceOpacity * 255).toString(16).padStart(2, '0');
  return {
    dark,
    ...surface,
    card: surface.card + alpha,
    raised: surface.raised + alpha,
    opaqueCard: surface.card,
    opaqueRaised: surface.raised,
    border: surface.border + alpha,
    divider: surface.divider + alpha,
    controlBorder: surface.controlBorder + alpha,
    accentBorder: accent + alpha,
    focusBorder: accentForeground + alpha,
    accent,
    accentText: accentForeground,
    accentFill: dark ? darkAccentFill(accent, muted) : accent,
    accentFillText: dark ? text : accentInk,
    accentFillMuted: dark ? muted : accentInk,
    onAccent: accentInk,
    positive: dark ? '#87DC92' : '#267841',
    negative: dark ? '#F3A19B' : '#B93633',
    warning: dark ? '#EBC581' : '#835B17',
  };
}
