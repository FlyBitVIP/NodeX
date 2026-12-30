import surfaces from './surfaces.json';
export interface HSV {h: number; s: number; v: number}
export function hsvToHex({h, s, v}: HSV): string {
  h = ((h % 360) + 360) % 360; s = Math.max(0, Math.min(1, s)); v = Math.max(0, Math.min(1, v));
  const f = (n: number) => {const k = (n + h / 60) % 6; return Math.round(255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));};
  return '#' + [f(5), f(3), f(1)].map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase();
}
export function hexToHsv(hex: string): HSV {
  const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  const h = !delta ? 0 : max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return {h: (h * 60 + 360) % 360, s: max ? delta / max : 0, v: max};
}
function luminance(hex: string): number {
  const rgb = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255).map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
}
export function contrastRatio(first: string, second: string): number {
  const a = luminance(first), b = luminance(second); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}
export function onAccent(accent: string): string {
  const white = contrastRatio(accent, '#FFFFFF'), dark = contrastRatio(accent, '#111111');
  // 中灰色存在白色与近黑色都略低于 4.5 的窄区间，此时使用纯黑色补足对比度。
  if (white < 4.5 && dark < 4.5) return '#000000';
  return white >= dark ? '#FFFFFF' : '#111111';
}

/** 暗色模式保留标签本身的颜色。浅主题色用同色相的较深填充，保证标签对比度。 */
export function darkAccentFill(accent: string, foreground: string): string {
  if (contrastRatio(accent, foreground) >= 4.5) return accent;
  const hsv = hexToHsv(accent);
  for (let step = 19; step > 0; step--) {
    const candidate = hsvToHex({...hsv, v: hsv.v * step / 20});
    if (contrastRatio(candidate, foreground) >= 4.5) return candidate;
  }
  return '#000000';
}
/** 高亮文字保留色相，并在当前背景上保证可读性，避免黄色主题配白字。 */
export function accentText(accent: string, dark: boolean): string {
  // 选中导航等文字实际位于 raised 表面，按最不利的表面校验，卡片/页面背景也能覆盖。
  const background = (dark ? surfaces.dark : surfaces.light).raised;
  if (contrastRatio(accent, background) >= 4.5) return accent;
  const hsv = hexToHsv(accent);
  for (let step = 1; step <= 20; step++) {
    const ratio = step / 20;
    const candidate = hsvToHex({...hsv, s: dark ? hsv.s * (1 - ratio) : hsv.s, v: dark ? hsv.v + (1 - hsv.v) * ratio : hsv.v * (1 - ratio)});
    if (contrastRatio(candidate, background) >= 4.5) return candidate;
  }
  return dark ? '#FFFFFF' : '#111111';
}
