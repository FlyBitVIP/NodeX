import assert from 'node:assert/strict';
import test from 'node:test';
import {contrastRatio, hexToHsv, hsvToHex, onAccent} from '../src/color';
import {colorsFor} from '../src/theme';

test('HSV与RGB往返保留色盘颜色，色相回绕和饱和度亮度边界有效', () => {
  for (const r of [0, 51, 102, 153, 204, 255]) for (const g of [0, 51, 102, 153, 204, 255]) for (const b of [0, 51, 102, 153, 204, 255]) {
    const hex = '#' + [r, g, b].map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase();
    assert.equal(hsvToHex(hexToHsv(hex)), hex);
  }
  assert.equal(hsvToHex({h: -60, s: 1, v: 1}), '#FF00FF');
  assert.equal(hsvToHex({h: 720, s: 2, v: 2}), '#FF0000');
  assert.equal(hsvToHex({h: 120, s: -1, v: .5}), '#808080');
  assert.equal(hsvToHex({h: 120, s: 1, v: -1}), '#000000');
});

test('任意色盘的按钮前景达到4.5，黄色黑色和中灰边界不再默认白字', () => {
  assert.notEqual(onAccent('#F4D35E'), '#FFFFFF');
  assert.equal(onAccent('#000000'), '#FFFFFF');
  assert.equal(onAccent('#777777'), '#000000');
  for (const r of ['00', '33', '66', '99', 'CC', 'FF']) for (const g of ['00', '33', '66', '99', 'CC', 'FF']) for (const b of ['00', '33', '66', '99', 'CC', 'FF']) {
    const accent = `#${r}${g}${b}`;
    assert.ok(contrastRatio(accent, onAccent(accent)) >= 4.5, accent);
  }
});

test('明暗桌面与移动主题在卡片、选中面和背景上均有可读高亮文字', () => {
  for (const dark of [false, true]) for (const desktop of [false, true]) for (const accent of ['#2F80FF', '#F28A45', '#F4D35E', '#000000', '#FFFFFF', '#777777', '#FF0000', '#00FF00', '#0000FF']) {
    const colors = colorsFor(dark, desktop, accent);
    assert.ok(contrastRatio(colors.accent, colors.onAccent) >= 4.5, `${dark}/${desktop}/${accent} onAccent`);
    assert.ok(contrastRatio(colors.accentFill, colors.accentFillText) >= 4.5, `${dark}/${desktop}/${accent} 高亮主文字`);
    assert.ok(contrastRatio(colors.accentFill, colors.accentFillMuted) >= 4.5, `${dark}/${desktop}/${accent} 高亮次文字`);
    if (dark) {
      assert.equal(colors.accentFillText, colors.text);
      assert.equal(colors.accentFillMuted, colors.muted);
    } else {
      assert.equal(colors.accentFill, colors.accent);
      assert.equal(colors.accentFillText, colors.onAccent);
      assert.equal(colors.accentFillMuted, colors.onAccent);
    }
    for (const surface of ['card', 'raised', 'background'] as const) {
      assert.ok(contrastRatio(colors.accentText, colors[surface]) >= 4.5, `${dark}/${desktop}/${accent} ${surface}`);
    }
  }
  assert.equal(colorsFor(true, true, '#f4d35e').accent, '#F4D35E');
  assert.equal(colorsFor(true, true, 'invalid').accent, '#2F80FF');
  assert.equal(colorsFor(false, false, '#bad').accent, '#F28A45');
});

test('暗色页面、菜单、卡片按相同灰阶排列，所有正文与功能状态在每层都清晰可读', () => {
  const desktop = colorsFor(true, true), mobile = colorsFor(true, false);
  for (const key of ['background', 'card', 'raised', 'border'] as const) {
    assert.equal(desktop[key], mobile[key]);
    for (const ink of ['text', 'muted', 'positive', 'negative', 'warning'] as const) assert.ok(contrastRatio(desktop[ink], desktop[key]) >= 4.5);
  }
  assert.ok(contrastRatio(desktop.background, '#FFFFFF') > contrastRatio(desktop.card, '#FFFFFF'));
  assert.ok(contrastRatio(desktop.card, '#FFFFFF') > contrastRatio(desktop.raised, '#FFFFFF'));
  assert.ok(contrastRatio(mobile.card, '#FFFFFF') > contrastRatio('#141414', '#FFFFFF'));
});

test('组件透明度同时作用于面板底色、描边和分隔线，保留前景颜色', () => {
  for (const dark of [false, true]) {
    const accent = '#1C954B';
    const opaque = colorsFor(dark, true, accent);
    assert.equal(opaque.accentBorder, opaque.accent);
    assert.equal(opaque.focusBorder, opaque.accentText);
    for (const [opacity, alpha] of [[0, '00'], [.4, '66'], [1, '']] as const) {
      assert.deepEqual(colorsFor(dark, true, accent, opacity), {
        ...opaque,
        card: opaque.card + alpha,
        raised: opaque.raised + alpha,
        border: opaque.border + alpha,
        divider: opaque.divider + alpha,
        controlBorder: opaque.controlBorder + alpha,
        accentBorder: opaque.accentBorder + alpha,
        focusBorder: opaque.focusBorder + alpha,
      });
    }
  }
});
