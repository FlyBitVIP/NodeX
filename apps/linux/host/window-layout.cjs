const FULL_HD_WIDTH = 1920;
const FULL_HD_HEIGHT = 1080;

function initialWindowLayout(display) {
  const {bounds, scaleFactor, workArea} = display;
  // Electron 的显示范围和窗口尺寸均是 DIP；先换算成物理像素，再判断分辨率。
  const screenWidth = Math.round(bounds.width * scaleFactor);
  const screenHeight = Math.round(bounds.height * scaleFactor);
  const largerThanFullHd = screenWidth >= FULL_HD_WIDTH && screenHeight >= FULL_HD_HEIGHT &&
    (screenWidth > FULL_HD_WIDTH || screenHeight > FULL_HD_HEIGHT);

  // 普通窗口的默认尺寸扣除系统面板占用的空间，最大化后还原时也使用该尺寸。
  const width = Math.min(workArea.width, largerThanFullHd ? Math.round(FULL_HD_WIDTH / scaleFactor) : 1220);
  const height = Math.min(workArea.height, largerThanFullHd ? Math.round(FULL_HD_HEIGHT / scaleFactor) : 800);
  return {
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.floor((workArea.height - height) / 2),
    width,
    height,
    // 高缩放时最小尺寸受初始窗口大小限制。
    minWidth: Math.min(760, width),
    minHeight: Math.min(550, height),
    maximized: !largerThanFullHd,
  };
}

module.exports = {initialWindowLayout};
