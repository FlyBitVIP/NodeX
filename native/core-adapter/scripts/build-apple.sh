#!/usr/bin/env bash
set -euo pipefail

# Apple 平台构建依赖 macOS 上完整的 Xcode 和 Apple SDK。
if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' 'Apple XCFramework 需要 macOS 和 Xcode。' >&2
  exit 1
fi
# Xcode 可能把 /private/tmp 缩写成 /tmp。Node 用真实路径判断 CLI 入口，路径不统一会跳过配置输出。
adapter_root="$(cd "$(dirname "$0")/.." && pwd -P)"
nodex_root="$(cd "$adapter_root/../.." && pwd -P)"
output_path="${NODEX_APPLE_OUTPUT:-$adapter_root/build/NodexCore.xcframework}"
tool_root="$nodex_root/.cache/gomobile-bin"
mkdir -p "$tool_root" "$(dirname "$output_path")"
cd "$adapter_root"
xcode-select -p >/dev/null
export GOWORK=off
"${NODE_BINARY:-node}" "$adapter_root/scripts/prepare-mihomo.mjs"
export TMPDIR="$nodex_root/.cache/gomobile-tmp"
mkdir -p "$TMPDIR"
GOOS= GOARCH= CGO_ENABLED=0 go build -o "$tool_root/" golang.org/x/mobile/cmd/gomobile golang.org/x/mobile/cmd/gobind
"${NODE_BINARY:-node}" "$adapter_root/scripts/prepare-geo.mjs"
targets="${NODEX_APPLE_TARGETS:-ios,iossimulator,macos}"
ldflags='-s -w'
# macOS 更新使用公开配置中的地址和验签公钥。
if [[ ",$targets," == *,macos,* ]]; then
  config="${NODEX_UPDATE_CONFIG_FILE:-$nodex_root/.release-signing/shared/update-config.json}"
  if [[ -n "${NODEX_UPDATE_CONFIG_FILE:-}" || -f "$config" ]]; then
    public_config=$("${NODE_BINARY:-node}" "$nodex_root/scripts/read-update-public-config.mjs" "$config")
    [[ -n "$public_config" ]] || { echo 'error: 在线更新公开配置未生成。' >&2; exit 1; }
    ldflags+=" -X nodex/core-adapter/updater.PublicConfigBase64=$public_config"
  fi
fi
PATH="$tool_root:$PATH" "$tool_root/gomobile" bind \
  -target="$targets" -prefix=Nodex -tags=with_gvisor,nodex_geo_bundle \
  -iosversion="${NODEX_IOS_MIN:-15.1}" -macosversion="${NODEX_MACOS_MIN:-12.0}" \
  -ldflags="$ldflags" -o "$output_path" ./mobile
printf '%s\n' "$output_path"
