import assert from 'node:assert/strict';
import test from 'node:test';
import {measureMenuAnchor, menuPosition} from '../src/menu-position';

test('菜单使用触发控件实测右下角，与宿主处于同一窗口坐标系', () => {
  let anchor: [number, number] | undefined;
  measureMenuAnchor({measureInWindow: done => done(1530, 58, 32, 32)}, (x, y) => {anchor = [x, y];});
  assert.deepEqual(anchor, [1562, 90]);
  const position = menuPosition({x: anchor![0], y: anchor![1]}, {x: 0, y: 0, width: 1584, height: 900}, 4, true);
  assert.equal(position.left, 1334); assert.equal(position.top, 98);
  assert.equal(position.left + position.width, 1562);
});

test('最大化后依实测宿主宽度限位，非零窗口原点不会让菜单飞向旧窗口左边', () => {
  const position = menuPosition({x: 2482, y: 150}, {x: 100, y: 50, width: 2400, height: 900}, 4, true);
  assert.equal(position.left, 2154); assert.equal(position.top, 108);
  assert.equal(100 + position.left + position.width, 2482);
  assert.ok(position.left > 2000, '不能用先前1440宽的屏幕快照限位');
});

test('小窗口和底边菜单保持可见且可滚动，不接受未就绪测量', () => {
  const position = menuPosition({x: 20, y: 190}, {x: 0, y: 0, width: 200, height: 200}, 6, true);
  assert.equal(position.left, 8); assert.equal(position.width, 184);
  assert.equal(position.top, 44); assert.equal(position.height, 148);
  let calls = 0;
  measureMenuAnchor(undefined, () => calls++);
  measureMenuAnchor({measureInWindow: done => done(NaN, 0, 32, 32)}, () => calls++);
  measureMenuAnchor({measureInWindow: done => done(20, 20, 0, 32)}, () => calls++);
  assert.equal(calls, 0);
});

test('手机分组下拉按控件左侧对齐，多分组限制高度并留在屏幕内', () => {
  const host = {x: 0, y: 24, width: 360, height: 640};
  const dropdown = {x: 16, y: 164, width: 204, height: 44};
  const position = menuPosition({x: 220, y: 208, dropdown}, host, 40, false);
  assert.equal(position.left, 16);
  assert.equal(position.top, 188);
  assert.ok(position.width >= dropdown.width);
  assert.ok(position.height < 40 * 44);
  assert.ok(position.top + position.height <= host.height - 8);
});

test('分组列表在底部向上展开，即使触发器很宽也不会超出窗口', () => {
  const host = {x: 12, y: 20, width: 320, height: 300};
  const dropdown = {x: 16, y: 250, width: 312, height: 44};
  const position = menuPosition({x: 328, y: 294, dropdown}, host, 16, false);
  assert.equal(position.top + position.height, dropdown.y - host.y - 4);
  assert.ok(position.left >= 8 && position.top >= 8);
  assert.ok(position.left + position.width <= host.width - 8);
});
