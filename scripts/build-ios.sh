#!/usr/bin/env bash
set -euo pipefail

# Ad Hoc IPA 仅适用于描述文件中登记的设备。
if [[ ${1:-} == --help ]]; then echo '用法：bash scripts/build-ios.sh [--reuse vYYYY.MMDD.HHMMSS]'; exit 0; fi
if [[ $# != 0 ]] && [[ $# != 2 || "$1" != --reuse || ! "$2" =~ ^v[0-9]{4}\.[0-9]{4}\.[0-9]{6}$ ]]; then
  echo '请提供有效的 --reuse 版本号，或省略参数创建新版本。' >&2; exit 2
fi
[[ $(uname -s) == Darwin ]] || { echo 'iOS 归档需要安装完整 Xcode 的 Mac。' >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd -P)
project="$root/apps/mobile/ios"
source "$root/scripts/apple-signing.sh"
NODE_BINARY=$(command -v node)
export NODE_BINARY
directory=$(apple_signing_root "$root" ios)
load_apple_signing "$root" ios "$directory"
NODEX_RELEASE_VERSION=$("$NODE_BINARY" "$root/scripts/prepare-version.mjs" "$@")
export NODEX_RELEASE_VERSION

mkdir -p "$root/.cache/ios-packages" "$root/output/ios"
stage=$(mktemp -d "$root/.cache/ios-packages/.package-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
(cd "$project" && pod install)
xcodebuild -workspace "$project/Nodex.xcworkspace" -scheme Nodex -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$stage/Nodex.xcarchive" archive

export_apple_archive ios "$stage/Nodex.xcarchive" "$stage/export" "$stage/ExportOptions.plist"
ipa="$stage/export/Nodex.ipa"
ditto -x -k "$ipa" "$stage/verify"
app="$stage/verify/Payload/Nodex.app"
codesign --verify --deep --strict "$app"
for item in "$app" "$app/PlugIns/NodexPacketTunnel.appex" "$app/PlugIns/NodexConnectionControl.appex"; do
  codesign --verify --strict --test-requirement "=certificate leaf = H\"$NODEX_IOS_CERTIFICATE_SHA1\"" "$item"
done
[[ "$("$NODE_BINARY" "$root/scripts/prepare-version.mjs" --check)" == "$NODEX_RELEASE_VERSION" ]]
mv -f -- "$ipa" "$root/output/ios/nodex-ios-adhoc.ipa"
printf '%s\n' "$root/output/ios/nodex-ios-adhoc.ipa"
