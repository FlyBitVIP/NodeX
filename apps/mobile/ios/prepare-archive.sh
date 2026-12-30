#!/bin/sh
# 两个 Apple scheme 共用此归档预操作；宿主与扩展只构建一份静态内核。
set -eu
root=$(CDPATH= cd -- "$SRCROOT/../../.." && pwd)
# 某些 Xcode 调用只记录 scheme 预操作的退出码。先移除本工程的成功标记，
# 扩展的正式编译阶段会强制检查它，预操作失败时不能继续归档此前构建的内核。
stamp="$PROJECT_TEMP_DIR/NodexCoreArchive.ready"
mkdir -p "$PROJECT_TEMP_DIR"
rm -f "$stamp"
if [ -f "$SRCROOT/.xcode.env" ]; then . "$SRCROOT/.xcode.env"; fi
if [ -f "$SRCROOT/.xcode.env.local" ]; then . "$SRCROOT/.xcode.env.local"; fi
if [ -n "${NODEX_RELEASE_VERSION:-}" ]; then
  "${NODE_BINARY:-node}" "$root/scripts/prepare-version.mjs" --reuse "$NODEX_RELEASE_VERSION"
else
  "${NODE_BINARY:-node}" "$root/scripts/prepare-version.mjs"
fi
# 内核输出路径与 Xcode 工程引用一致，避免归档链接错误的框架。
export NODEX_APPLE_OUTPUT="$root/native/core-adapter/build/NodexCore.xcframework"
if [ "${NODEX_APPLE_TARGETS:-}" = macos ] && [ "${PLATFORM_NAME:-macosx}" = macosx ]; then
  export NODEX_APPLE_OUTPUT="$root/native/core-adapter/build/macos/NodexCore.xcframework"
fi
/bin/bash "$root/native/core-adapter/scripts/build-apple.sh"
test -f "$NODEX_APPLE_OUTPUT/Info.plist"
touch "$stamp"
