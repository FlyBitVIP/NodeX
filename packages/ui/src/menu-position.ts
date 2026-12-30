export interface MenuFrame {x: number; y: number; width: number; height: number}
export interface MenuMeasurable {measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void}

export const MENU_ROW_HEIGHT = 44;
export const MENU_PADDING = 6;
export const menuContentHeight = (count: number) => count * MENU_ROW_HEIGHT + MENU_PADDING * 2 + 2;

/** 按钮与宿主均使用原生实测窗口坐标，避免 pageX/屏幕尺寸滞后或 DPI 混用。 */
export function measureMenuFrame(view: MenuMeasurable | null | undefined, measured: (frame: MenuFrame) => void) {
  view?.measureInWindow((x, y, width, height) => {
    if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) measured({x, y, width, height});
  });
}

export function measureMenuAnchor(view: MenuMeasurable | null | undefined, open: (x: number, y: number, frame: MenuFrame) => void) {
  measureMenuFrame(view, frame => open(frame.x + frame.width, frame.y + frame.height, frame));
}

export function menuPosition(anchor: {x: number; y: number; dropdown?: MenuFrame}, host: MenuFrame, count: number, desktop: boolean) {
  const margin = 8, topInset = desktop ? 44 : margin;
  // 分组下拉与触发器左边缘对齐。优先向下展开，空间不足时向上展开，并在菜单内滚动。
  if (anchor.dropdown) {
    const trigger = anchor.dropdown;
    const width = Math.max(1, Math.min(Math.max(228, trigger.width), host.width - margin * 2));
    const left = Math.max(margin, Math.min(trigger.x - host.x, host.width - width - margin));
    const below = trigger.y + trigger.height - host.y + 4;
    const above = trigger.y - host.y - 4;
    const spaceBelow = host.height - margin - below;
    const spaceAbove = above - topInset;
    const wanted = menuContentHeight(Math.min(count, 7));
    const opensDown = spaceBelow >= wanted || spaceBelow >= spaceAbove;
    const height = Math.max(1, Math.min(wanted, opensDown ? spaceBelow : spaceAbove));
    return {left, top: opensDown ? below : above - height, width, height, maxHeight: height};
  }
  const width = Math.max(1, Math.min(228, host.width - margin * 2));
  const maxHeight = Math.max(1, Math.min(menuContentHeight(count), host.height - topInset - margin));
  return {
    left: Math.max(margin, Math.min(anchor.x - host.x - width, host.width - width - margin)),
    top: Math.max(topInset, Math.min(anchor.y - host.y + margin, host.height - maxHeight - margin)),
    width, height: maxHeight, maxHeight,
  };
}
