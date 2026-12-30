#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 2 || $# == 3 ]] || fail '用法：bash scripts/sign-macos-local-check.sh Nodex.app 证书SHA1 [签名钥匙串路径]'
[[ "$(uname -s)" == Darwin ]] || fail '本机检查包需要在 macOS 上签名。'

[[ -d "$1" && ! -L "$1" ]] || fail '未找到可签名的 Nodex 应用。'
app="$(cd -- "$1" && pwd -P)"
identity="$2"
[[ "$app" == *.app && "$identity" =~ ^[0-9a-fA-F]{40}$ ]] || fail '请提供应用路径和固定签名证书的 SHA-1 指纹。'

plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$2"; }
info="$app/Contents/Info.plist"
bundle_id="$(plist CFBundleIdentifier "$info")"
executable="$(plist CFBundleExecutable "$info")"
[[ "$bundle_id" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ && -n "$executable" && "$executable" != */* ]] ||
  fail 'Nodex 主应用标识或可执行文件名称无效。'

# 本机检查签名仅适用于声明了检查密钥服务的构建。
[[ ! -e "$app/Contents/embedded.provisionprofile" ]] || fail '本机检查签名不适用于带正式描述文件的应用。'
if ! strings -a "$app/Contents/MacOS/$executable" | grep -F 'nodex.local-check.encryption.v1' >/dev/null; then
  fail '请用 NODEX_LOCAL_CHECK 构建本机检查包，再执行本机签名。'
fi

helper="$app/Contents/MacOS/nodex-mactun"
[[ -x "$helper" && ! -L "$helper" ]] || fail '未找到独立 TUN 助手。'

# 钥匙串按 Bundle ID 和证书识别应用的签名身份。
requirement="identifier \"$bundle_id\" and certificate leaf = H\"$identity\""
p12_file=${NODEX_MACOS_LOCAL_SIGN_P12_FILE:-}
password_file=${NODEX_MACOS_LOCAL_SIGN_PASSWORD_FILE:-}
keychain=${3:-}
if [[ -n "$p12_file" || -n "$password_file" ]]; then
  [[ -z "$keychain" ]] || fail '请为本机签名选择 PKCS#12 文件或签名钥匙串。'
  [[ -f "$p12_file" && -r "$p12_file" && -f "$password_file" && -r "$password_file" ]] ||
    fail 'PKCS#12 签名需要可读取的证书文件和密码文件。'
  command -v rcodesign >/dev/null || fail '请安装 rcodesign，再使用 PKCS#12 签名。'
  requirement_file="$(mktemp "${TMPDIR:-/tmp}/nodex-local-check-requirement.XXXXXXXX")"
  trap 'rm -f -- "$requirement_file"' EXIT
  csreq -r "=$requirement" -b "$requirement_file"
  # 嵌套代码一并签名，签名进程从文件读取口令。
  rcodesign sign --timestamp-url none --p12-file "$p12_file" --p12-password-file "$password_file" \
    --code-requirements-file "$requirement_file" "$app"
else
  sign=(--force --sign "$identity" --timestamp=none)
  if [[ -n "$keychain" ]]; then sign+=(--keychain "$keychain"); fi
  shopt -s nullglob
  for directory in "$app/Contents/Frameworks"; do
    for framework in "$directory"/*.framework "$directory"/*.dylib; do
      [[ ! -L "$framework" ]] || continue
      codesign "${sign[@]}" "$framework"
    done
  done
  codesign "${sign[@]}" "$helper"
  codesign "${sign[@]}" --requirements "=designated => $requirement" "$app"
fi
codesign --verify --deep --strict "$app"
codesign --verify --strict --test-requirement "=$requirement" "$app"
