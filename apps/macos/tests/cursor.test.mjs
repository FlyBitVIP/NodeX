import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const patch = await read('../../../patches/react-native-macos@0.83.0.patch');
const viewPath = 'React/Fabric/Mounting/ComponentViews/View/RCTViewComponentView.mm';
const switchPath = 'ReactApple/Libraries/RCTUIKit/RCTUISwitch.m';

function patchFor(path) {
  const section = patch.split('diff --git a/').find(part => part.startsWith(path + ' b/'));
  assert.ok(section, '缺少原生补丁 ' + path);
  return section;
}

test('macOS 构建使用已锁定的光标补丁，Fabric 切换光标后按新属性重建区域', async () => {
  const lock = await read('../../../pnpm-lock.yaml');
  const hash = createHash('sha256').update(patch).digest('hex');
  assert.ok(lock.includes('react-native-macos@0.83.0: ' + hash));
  assert.ok(lock.includes('react-native-macos@0.83.0(patch_hash=' + hash + ')'));
  const view = patchFor(viewPath);
  assert.match(view, /cursorChanged = oldViewProps.cursor != newViewProps.cursor;/);
  assert.match(view, /_props = std::static_pointer_cast<const ViewProps>\(props\);\s+\+#if TARGET_OS_OSX[\s\S]*?if \(cursorChanged\)[\s\S]*?invalidateCursorRectsForView:self/);
});

test('macOS 原生开关按可用状态显示手形，保持原有鼠标、键盘和开关事件', () => {
  const control = patchFor(switchPath);
  assert.match(control, /resetCursorRects[\s\S]*?if \(self.isEnabled\)[\s\S]*?addCursorRect:self.bounds cursor:NSCursor.pointingHandCursor/);
  assert.match(control, /\[super setEnabled:enabled\];[\s\S]*?wasEnabled != self.isEnabled[\s\S]*?invalidateCursorRectsForView:self/);
  assert.doesNotMatch(control, /^\+.*\b(mouseDown|mouseUp|keyDown|performClick|setOn|sendAction):/m);
});

// 编译已安装的 RCTUISwitch，验证依赖中的光标补丁已生效。
test('AppKit 原生开关启用、禁用、重新启用时注册正确的光标区域', {skip: process.platform !== 'darwin'}, async () => {
  const root = dirname(createRequire(import.meta.url).resolve('react-native-macos/package.json'));
  const view = await readFile(join(root, viewPath), 'utf8');
  assert.match(view, /if \(cursorChanged\)\s*\{\s*\[self.window invalidateCursorRectsForView:self\]/,
    '请先执行 pnpm install --frozen-lockfile 应用原生补丁');
  const dir = await mkdtemp(join(tmpdir(), 'nodex-switch-cursor-'));
  try {
    const testFile = join(dir, 'switch.m');
    const binary = join(dir, 'switch');
    await writeFile(testFile, `
#import <AppKit/AppKit.h>
#import "RCTUISwitch.m"
@interface TestSwitch : RCTUISwitch
@property BOOL registeredHand;
@end
@implementation TestSwitch
- (void)addCursorRect:(NSRect)rect cursor:(NSCursor *)cursor {
  if (NSEqualRects(rect, self.bounds) && [cursor isEqual:NSCursor.pointingHandCursor]) {
    self.registeredHand = YES;
  }
}
@end
int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    TestSwitch *control = [[TestSwitch alloc] initWithFrame:NSMakeRect(0, 0, 44, 24)];
    for (NSNumber *state in @[@YES, @NO, @YES]) {
      control.enabled = state.boolValue;
      control.registeredHand = NO;
      [control resetCursorRects];
      if (control.registeredHand != state.boolValue) return 1;
    }
  }
  return 0;
}`);
    await exec('xcrun', ['--sdk', 'macosx', 'clang', '-fobjc-arc', '-mmacosx-version-min=14.0',
      '-framework', 'AppKit', '-I', dirname(join(root, switchPath)), testFile, '-o', binary]);
    await exec(binary);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
