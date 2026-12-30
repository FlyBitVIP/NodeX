#!/bin/bash
set -euo pipefail
umask 077

# codesign 的访问授权仅针对 Nodex 的平台签名钥匙串。
platform=${1:-}
case "$platform" in
  macos) name=mac-developer-id; issuer=developer-id-g2.cer ;;
  ios) name=ios-distribution; issuer=wwdr-g3.cer ;;
  *) echo '用法：bash scripts/import-apple-signing.sh macos|ios' >&2; exit 2 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd -P)
source "$root/scripts/apple-signing.sh"
directory="$(apple_signing_root "$root" "$platform")/$platform"
keychain="$HOME/Library/Keychains/nodex-$platform-release.keychain-db"
login="$HOME/Library/Keychains/login.keychain-db"
fingerprint=$(openssl x509 -inform DER -in "$directory/$name.cer" -noout -fingerprint -sha1 | sed 's/^.*=//; s/://g')
[[ "$fingerprint" =~ ^[0-9A-F]{40}$ ]]
if [[ -t 0 ]]; then printf '请输入 %s 的 PKCS#12 导入口令：' "$platform" >&2; fi
IFS= read -rs password
if [[ -t 0 ]]; then printf '\n' >&2; fi
[[ -n "$password" ]]
# PKCS#12 证书必须与目标签名身份一致。
pkcs12=(/usr/bin/openssl pkcs12)
if /usr/bin/openssl version | grep -Eq '^OpenSSL [3-9]\.'; then pkcs12+=(-legacy); fi
actual=$(printf '%s\n' "$password" | "${pkcs12[@]}" -in "$directory/$name.p12" -clcerts -nokeys -passin stdin |
  openssl x509 -noout -fingerprint -sha1 | sed 's/^.*=//; s/://g')
[[ "$actual" == "$fingerprint" ]] || { echo 'PKCS#12 与公开证书不匹配。' >&2; exit 1; }
if [[ ! -e "$keychain" ]]; then security create-keychain -p "$password" "$keychain"; fi
security unlock-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
if ! security find-identity -p codesigning "$keychain" | grep -F "$fingerprint" >/dev/null; then
  security import "$directory/$name.p12" -k "$keychain" -P "$password" -T /usr/bin/codesign -T /usr/bin/security
fi
if ! security find-identity -v -p codesigning "$keychain" | grep -F "$fingerprint" >/dev/null; then
  security import "$directory/$issuer" -k "$keychain"
fi
security find-identity -v -p codesigning "$keychain" | grep -F "$fingerprint" >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
security add-generic-password -U -s "app.nodex.release.signing.$platform" -a "$fingerprint" -w "$password" -T /usr/bin/security "$login"
unset password

# Xcode 调用 codesign 时按钥匙串列表顺序查找签名私钥。
search=("$keychain")
while IFS= read -r item; do
  [[ -z "$item" || "$item" == "$keychain" ]] || search+=("$item")
done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"([^"]+)"[[:space:]]*$/\1/')
security list-keychains -d user -s "${search[@]}"
printf '%s %s\n' "$platform" "$fingerprint"
