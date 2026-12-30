#!/bin/sh
set -eu

if [ -f "$SRCROOT/.xcode.env" ]; then . "$SRCROOT/.xcode.env"; fi
if [ -f "$SRCROOT/.xcode.env.local" ]; then . "$SRCROOT/.xcode.env.local"; fi
export NODE_BINARY="${NODE_BINARY:-node}"
export PROJECT_ROOT="${PROJECT_ROOT:-$SRCROOT/..}"
cd "$PROJECT_ROOT"

# 根据宿主目录实际解析 macOS 版依赖，兼容 pnpm 将它提升到工作区根目录。
bundle_script=$("$NODE_BINARY" -p 'require.resolve("react-native-macos/scripts/react-native-xcode.sh")')
exec /bin/bash "$bundle_script"
