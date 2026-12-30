#!/usr/bin/env bash
set -euo pipefail

if [[ "$ACTION" == install && ! -f "$PROJECT_TEMP_DIR/NodexCoreArchive.ready" ]]; then
  echo "error: 本次归档的内核尚未构建成功，请检查 Archive 预操作日志。" >&2
  exit 1
fi
# 与内核归档预操作读取相同的工具路径和公开更新配置。
if [[ -f "$SRCROOT/.xcode.env" ]]; then source "$SRCROOT/.xcode.env"; fi
if [[ -f "$SRCROOT/.xcode.env.local" ]]; then source "$SRCROOT/.xcode.env.local"; fi
cd "$SRCROOT/../../../native/core-adapter"
out="$TARGET_BUILD_DIR/$EXECUTABLE_FOLDER_PATH/nodex-mactun"
mkdir -p "$(dirname "$out")" "$DERIVED_FILE_DIR/nodex-helper"
slices=()
update_slices=()
# 更新助手是普通用户进程，独立验证与内核相同的发行清单，不使用 TUN 的系统权限。
root="$(cd ../.. && pwd -P)"
config="${NODEX_UPDATE_CONFIG_FILE:-$root/.release-signing/shared/update-config.json}"
update_flags='-s -w'
if [[ -n "${NODEX_UPDATE_CONFIG_FILE:-}" || -f "$config" ]]; then
  public_config=$("${NODE_BINARY:-node}" "$root/scripts/read-update-public-config.mjs" "$config")
  [[ -n "$public_config" ]] || { echo 'error: 在线更新公开配置未生成。' >&2; exit 1; }
  update_flags+=" -X nodex/core-adapter/updater.PublicConfigBase64=$public_config"
fi
for arch in $ARCHS; do
  case "$arch" in
    x86_64) target=amd64 ;;
    arm64) target=arm64 ;;
    *) echo "error: 不支持的架构 $arch" >&2; exit 1 ;;
  esac
  file="$DERIVED_FILE_DIR/nodex-helper/$target"
  # launchd 套接字和对端签名校验使用 macOS SDK，不引入额外的第三方运行库。
  GOWORK=off GOOS=darwin GOARCH="$target" CGO_ENABLED=1 CC="$(xcrun --sdk macosx -f clang)" \
    CGO_CFLAGS="-arch $arch -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
    CGO_LDFLAGS="-arch $arch -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
    go build -trimpath -ldflags='-s -w' -o "$file" ./cmd/nodex-mactun
  slices+=("$file")
  GOWORK=off GOOS=darwin GOARCH="$target" CGO_ENABLED=1 CC="$(xcrun --sdk macosx -f clang)" \
    CGO_CFLAGS="-arch $arch -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
    CGO_LDFLAGS="-arch $arch -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
    go build -trimpath -ldflags="$update_flags" -o "$file-update" ./cmd/nodex-macupdate
  update_slices+=("$file-update")
done
/usr/bin/lipo -create "${slices[@]}" -output "$out"
chmod 755 "$out"
# 开发构建使用临时签名以支持 Apple 芯片，正式包使用主程序的签名身份。
/usr/bin/codesign --force --sign - --timestamp=none "$out"
updater="$(dirname "$out")/nodex-updater"
/usr/bin/lipo -create "${update_slices[@]}" -output "$updater"
chmod 755 "$updater"
/usr/bin/codesign --force --sign - --timestamp=none "$updater"
