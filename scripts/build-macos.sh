#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：bash scripts/build-macos.sh [--arch amd64|arm64] [--reuse vYYYY.MMDD.HHMMSS] [--dmg-only|--local-check|--unsigned]
默认生成一次新的发布版本，为 Intel 和 Apple Silicon 各生成一个官网 DMG。
独立 TUN 版使用固定自签名证书，无需 Apple 开发者账号、描述文件或公证。
--local-check 使用固定签名证书生成本机检查包；--unsigned 生成未签名检查包。
--dmg-only 仅生成签名 DMG，更新清单交给持有共享签名私钥的 Windows 发布机生成。
EOF
}

fail() { printf '%s\n' "$*" >&2; exit 1; }

arch=both
requested_version=''
mode=release
dmg_only=false
while (($#)); do
  case "$1" in
    --arch)
      [[ $# -ge 2 && "$arch" == both ]] || fail '请提供一个目标架构：amd64 或 arm64。'
      case "$2" in amd64|arm64) arch="$2" ;; *) fail '支持的 macOS 架构为 amd64 和 arm64。' ;; esac
      shift 2
      ;;
    --reuse)
      [[ $# -ge 2 && -z "$requested_version" && "$2" =~ ^v[0-9]{4}\.[0-9]{4}\.[0-9]{6}$ ]] || fail '请使用 --reuse vYYYY.MMDD.HHMMSS。'
      requested_version="$2"
      shift 2
      ;;
    --local-check|--unsigned)
      [[ "$mode" == release ]] || fail '请在 --local-check 和 --unsigned 中选择一种检查模式。'
      mode="${1#--}"
      shift
      ;;
    --dmg-only) dmg_only=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ "$dmg_only" == false || "$mode" == release ]] || fail '--dmg-only 只适用于正式发布包。'

[[ "$(uname -s)" == Darwin ]] || fail 'macOS DMG 需要在安装了完整 Xcode 的 Mac 上构建。'
root="$(cd -- "$(dirname -- "$0")/.." && pwd -P)"
project="$root/apps/macos/macos"
cache="$root/.cache/macos-packages"
source "$root/scripts/apple-signing.sh"
signing_root=$(apple_signing_root "$root" macos)
signing_config="$signing_root/macos/config.json"

for tool in node go pod xcodebuild xcrun lipo ditto hdiutil; do
  command -v "$tool" >/dev/null || fail "缺少 macOS 构建工具 $tool。"
done
xcodebuild -version >/dev/null || fail '请使用 xcode-select 选择已安装的完整 Xcode。'
export NODE_BINARY="$(command -v node)"

config_value() {
  [[ -f "$signing_config" ]] || return 0
  "$NODE_BINARY" - "$signing_config" "$1" <<'NODE'
const {readFileSync} = require('node:fs');
const key = process.argv[3];
try {
  const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
  const value = data[key];
  if (value === undefined) process.exit(0);
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error();
  process.stdout.write(value.trim());
} catch {
  console.error('无效的 macOS 签名配置字段：' + key);
  process.exit(1);
}
NODE
}

NODEX_MACOS_BUNDLE_ID=${NODEX_MACOS_BUNDLE_ID:-$(config_value bundleId)}
NODEX_MACOS_BUNDLE_ID=${NODEX_MACOS_BUNDLE_ID:-app.nodex.client.macos}
export NODEX_MACOS_BUNDLE_ID
[[ "$NODEX_MACOS_BUNDLE_ID" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]] || fail 'macOS 应用 Bundle ID 无效。'

# 两个架构均在归档后签名，固定的签名身份支持跨版本复用钥匙串授权。
signing=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO)
if [[ "$mode" == local-check ]]; then
  local_identity=${NODEX_MACOS_LOCAL_SIGN_IDENTITY:-$(config_value localSigningIdentity)}
  local_keychain=${NODEX_MACOS_LOCAL_SIGN_KEYCHAIN:-$(config_value localSigningKeychain)}
  local_p12=${NODEX_MACOS_LOCAL_SIGN_P12_FILE:-$(config_value localSigningP12File)}
  local_password_file=${NODEX_MACOS_LOCAL_SIGN_PASSWORD_FILE:-$(config_value localSigningPasswordFile)}
  local_password_service=$(config_value localSigningPasswordService)
  [[ "$local_identity" =~ ^[0-9a-fA-F]{40}$ ]] ||
    fail '请设置 NODEX_MACOS_LOCAL_SIGN_IDENTITY 或 .release-signing/macos/config.json 中的 localSigningIdentity，使用同一张证书的 SHA-1 指纹。'
  if [[ -n "$local_p12" || -n "$local_password_file" || -n "$local_password_service" ]]; then
    [[ -z "$local_keychain" ]] || fail '请为本机签名选择 PKCS#12 文件或签名钥匙串。'
    if [[ -n "$local_p12" && "$local_p12" != */* ]]; then local_p12="$signing_root/macos/$local_p12"
    elif [[ -n "$local_p12" && "$local_p12" != /* ]]; then local_p12="$root/$local_p12"; fi
    if [[ -n "$local_password_file" && "$local_password_file" != /* ]]; then local_password_file="$root/$local_password_file"; fi
    [[ -f "$local_p12" && -r "$local_p12" && ( -r "$local_password_file" || -n "$local_password_service" ) ]] ||
      fail '请配置可读取的本机检查证书和对应口令。'
    command -v rcodesign >/dev/null || fail '请安装 rcodesign，再使用 PKCS#12 签名。'
  fi
elif [[ "$mode" == release ]]; then
  # 正式包的签名身份由 TUN 助手的证书指纹限定。
  trust="$root/native/core-adapter/internal/mactun"
  release_identity="$(tr -d '\r\n' < "$trust/signer.sha1")"
  helper_revision="$(tr -d '\r\n' < "$trust/revision")"
  [[ "$release_identity" =~ ^[a-fA-F0-9]{40}$ && "$helper_revision" =~ ^[1-9][0-9]{0,9}$ ]] || fail 'TUN 助手发布身份或版本无效。'
  release_p12=${NODEX_MACOS_RELEASE_P12_FILE:-"$signing_root/macos/nodex-tun-release.p12"}
  release_password=${NODEX_MACOS_RELEASE_PASSWORD_FILE:-}
  [[ -f "$release_p12" && -f "$release_password" ]] || fail '需要独立版发布证书及 NODEX_MACOS_RELEASE_PASSWORD_FILE 指定的临时密码文件。'
  command -v rcodesign >/dev/null || fail '请安装 rcodesign。'
  shared="$signing_root/shared"
  if [[ ! -d "$shared" && -f "$signing_root/update-config.json" ]]; then shared="$signing_root"; fi
  update_config=${NODEX_UPDATE_CONFIG_FILE:-"$shared/update-config.json"}
  manifest_signing_key=${NODEX_UPDATE_SIGNING_KEY_FILE:-"$shared/nodex-manifest-ed25519.key"}
  [[ -f "$update_config" ]] || fail '正式发布缺少更新公开配置。'
  export NODEX_UPDATE_CONFIG_FILE="$(cd -- "$(dirname -- "$update_config")" && pwd -P)/${update_config##*/}"
  # 归档预操作和更新助手共用公开更新配置。
  signing+=("NODEX_UPDATE_CONFIG_FILE=$NODEX_UPDATE_CONFIG_FILE" "NODE_BINARY=$NODE_BINARY")
  update_public_config=$("$NODE_BINARY" "$root/scripts/read-update-public-config.mjs" "$NODEX_UPDATE_CONFIG_FILE")
  [[ -n "$update_public_config" ]] || fail '在线更新公开配置未生成。'
  [[ "$dmg_only" == true || -f "$manifest_signing_key" ]] || fail '缺少 Ed25519 清单签名私钥。仅在本机生成签名 DMG 时请使用 --dmg-only。'
fi

if [[ -n "$requested_version" ]]; then
  version="$("$NODE_BINARY" "$root/scripts/prepare-version.mjs" --reuse "$requested_version")"
else
  version="$("$NODE_BINARY" "$root/scripts/prepare-version.mjs")"
fi
export NODEX_RELEASE_VERSION="$version"
version_file="$root/native/core-adapter/release/version.json"
marketing_version="$("$NODE_BINARY" -p 'require(process.argv[1]).storeVersion' "$version_file")"
build_version="$("$NODE_BINARY" -p 'require(process.argv[1]).appleBuild' "$version_file")"

mkdir -p "$cache"
[[ "$(cd -- "$cache" && pwd -P)" == "$cache" ]] || fail 'macOS 构建目录不能通过符号链接访问。'
stage="$(mktemp -d "$cache/.package-XXXXXXXX")"
cleanup() { [[ "$stage" == "$cache/.package-"* ]] && rm -rf -- "$stage"; }
trap cleanup EXIT
if [[ "$mode" == local-check && -z "$local_password_file" && -n "$local_password_service" ]]; then
  local_password_file="$stage/local-check.pass"
  (umask 077; security find-generic-password -s "$local_password_service" -a nodex-local-check -w "$HOME/Library/Keychains/login.keychain-db" > "$local_password_file")
fi

(cd -- "$project" && pod install)
[[ -d "$project/Nodex.xcworkspace" ]] || fail '未找到完成 CocoaPods 配置的 Nodex.xcworkspace。'

plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$2"; }

verify_bundle() {
  local bundle="$1" expected_id="$2" xcode_arch="$3" info executable
  info="$bundle/Contents/Info.plist"
  [[ -f "$info" && "$(plist CFBundleIdentifier "$info")" == "$expected_id" ]] || fail "未找到正确的应用：$expected_id。"
  executable="$(plist CFBundleExecutable "$info")"
  [[ -n "$executable" && "$executable" != */* && -f "$bundle/Contents/MacOS/$executable" ]] || fail "可执行文件缺失：$expected_id。"
  [[ "$(lipo -archs "$bundle/Contents/MacOS/$executable")" == "$xcode_arch" ]] || fail "架构与目标不符：$expected_id。"
  [[ "$(plist CFBundleShortVersionString "$info")" == "$marketing_version" && "$(plist CFBundleVersion "$info")" == "$build_version" ]] ||
    fail "版本与当前联发记录不符：$expected_id。"
  # 归档中的更新公钥必须与清单签名公钥一致。
  if [[ "$mode" == release ]]; then
    LC_ALL=C grep -aFq -- "$update_public_config" "$bundle/Contents/MacOS/$executable" ||
      fail '主程序缺少匹配的在线更新配置，请检查归档预操作。'
  fi
}

sign_standalone() {
  local app="$1" requirement helper_id
  requirement="identifier \"$NODEX_MACOS_BUNDLE_ID\" and certificate leaf = H\"$release_identity\""
  helper_id="$NODEX_MACOS_BUNDLE_ID.mactun.v$helper_revision"
  # 主程序的签名要求跨版本稳定，助手的签名标识包含独立版本号。
  csreq -r "=$requirement" -b "$stage/$target.req"
  rcodesign sign --timestamp-url none --p12-file "$release_p12" --p12-password-file "$release_password" \
    --code-requirements-file "$stage/$target.req" \
    --binary-identifier "Contents/MacOS/nodex-updater:$NODEX_MACOS_BUNDLE_ID.updater" \
    --code-signature-flags "Contents/MacOS/nodex-updater:runtime" \
    --binary-identifier "Contents/MacOS/nodex-mactun:$helper_id" \
    --code-signature-flags "Contents/MacOS/nodex-mactun:runtime" "$app"
  codesign --verify --strict --deep -R="$requirement" "$app"
  codesign --verify --strict -R="identifier \"$NODEX_MACOS_BUNDLE_ID.updater\" and certificate leaf = H\"$release_identity\"" "$app/Contents/MacOS/nodex-updater"
  codesign --verify --strict -R="identifier \"$helper_id\" and certificate leaf = H\"$release_identity\"" "$app/Contents/MacOS/nodex-mactun"
}

archs=(amd64 arm64)
if [[ "$arch" != both ]]; then archs=("$arch"); fi
images=()
release_packages=()
for target in "${archs[@]}"; do
  xcode_arch="$target"
  if [[ "$target" == amd64 ]]; then xcode_arch=x86_64; fi
  archive="$stage/$target.xcarchive"
  xcodebuild -workspace "$project/Nodex.xcworkspace" -scheme Nodex-macOS -configuration Release \
    -destination 'generic/platform=macOS' -derivedDataPath "$stage/DerivedData-$target" -archivePath "$archive" \
    ARCHS="$xcode_arch" ONLY_ACTIVE_ARCH=NO "${signing[@]}" archive
  app="$archive/Products/Applications/Nodex.app"
  verify_bundle "$app" "$NODEX_MACOS_BUNDLE_ID" "$xcode_arch"
  helper="$app/Contents/MacOS/nodex-mactun"
  updater="$app/Contents/MacOS/nodex-updater"
  [[ -x "$updater" && ! -L "$updater" && "$(lipo -archs "$updater")" == "$xcode_arch" ]] || fail '更新助手缺失或架构不符。'
  if [[ "$mode" == release ]]; then
    LC_ALL=C grep -aFq -- "$update_public_config" "$updater" || fail '更新助手缺少匹配的在线更新配置。'
  fi
  [[ -x "$helper" && ! -L "$helper" && "$(lipo -archs "$helper")" == "$xcode_arch" ]] || fail '独立 TUN 助手缺失或架构不符。'
  [[ ! -d "$app/Contents/Library/SystemExtensions" && ! -e "$app/Contents/embedded.provisionprofile" ]] || fail '构建包含旧版系统扩展或描述文件。'

  payload="$stage/payload-$target"
  mkdir "$payload"
  ditto "$app" "$payload/Nodex.app"
  ln -s /Applications "$payload/Applications"
  image="$stage/nodex-macos-$target.dmg"
  volume=Nodex
  if [[ "$mode" == local-check ]]; then
    NODEX_MACOS_LOCAL_SIGN_P12_FILE="$local_p12" NODEX_MACOS_LOCAL_SIGN_PASSWORD_FILE="$local_password_file" \
      bash "$root/scripts/sign-macos-local-check.sh" "$payload/Nodex.app" "$local_identity" "$local_keychain"
    image="$stage/nodex-macos-$target-local-check.dmg"
    volume='Nodex 本机检查'
  elif [[ "$mode" == unsigned ]]; then
    image="$stage/nodex-macos-$target-unsigned.dmg"
    volume='Nodex 本机检查（未签名）'
  else
    sign_standalone "$payload/Nodex.app"
  fi
  # 镜像容量包含 hdiutil 复制应用时的额外开销。
  payload_kib="$(du -sk "$payload" | cut -f1)"
  image_size_mib=$(((payload_kib + 1023) / 1024 + 128))
  hdiutil create -size "${image_size_mib}m" -format UDZO -volname "$volume" -srcfolder "$payload" "$image"

  if [[ "$mode" == release ]]; then
    codesign --sign - --identifier "$NODEX_MACOS_BUNDLE_ID.dmg.$target" --timestamp=none "$image"
    codesign --verify --strict "$image"
    printf '独立 TUN 版使用固定自签名，首次打开仍受 macOS 安全策略约束：%s\n' "${image##*/}" >&2
    release_packages+=(--package "$target=$image")
  fi
  images+=("$image")
done

[[ "$("$NODE_BINARY" "$root/scripts/prepare-version.mjs" --check)" == "$version" ]] || fail '构建期间工作区发布版本已变化。'
if [[ "$mode" == release && "$dmg_only" == false ]]; then
  # 更新清单中的哈希对应已签名的最终镜像。
  release_args=(--platform macos --version-file "$version_file" --config "$update_config"
    --signing-key "$manifest_signing_key" --publisher nodex-standalone --package-id "$NODEX_MACOS_BUNDLE_ID")
  if [[ -n "${NODEX_UPDATE_KEY_ID:-}" ]]; then release_args+=(--key-id "$NODEX_UPDATE_KEY_ID"); fi
  "$NODE_BINARY" "$root/scripts/write-dist-release.mjs" "${release_args[@]}" "${release_packages[@]}"
  exit
fi

for image in "${images[@]}"; do
  final="$cache/${image##*/}"
  [[ ! -d "$final" && ! -L "$final" ]] || fail "macOS 输出目标不是普通安装包：$final。"
done
for image in "${images[@]}"; do
  final="$cache/${image##*/}"
  mv -f -- "$image" "$final"
  printf '%s\n' "$final"
done
