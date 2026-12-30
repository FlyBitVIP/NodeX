#!/bin/bash

# 签名目录优先级为环境变量、项目目录、发布用户的默认目录。
apple_signing_root() {
  local project_root="$1" platform="$2" installed="$HOME/Library/Application Support/NodexRelease/signing"
  if [[ -n "${NODEX_SIGNING_DIRECTORY:-}" ]]; then printf '%s\n' "$NODEX_SIGNING_DIRECTORY"
  elif [[ -f "$project_root/.release-signing/$platform/config.json" || ! -f "$installed/$platform/config.json" ]]; then printf '%s\n' "$project_root/.release-signing"
  else printf '%s\n' "$installed"; fi
}

load_apple_signing() {
  local project_root="$1" platform="$2" directory="$3" bindings setting
  bindings=$("$NODE_BINARY" "$project_root/scripts/apple-release-signing.mjs" "$platform" "$directory") || return 1
  while IFS= read -r setting; do export "$setting"; done <<< "$bindings"
}

# Xcode 导出时分别匹配宿主和扩展的描述文件，并为 Developer ID 分发包添加可信时间戳。
export_apple_archive() {
  local platform="$1" archive="$2" output="$3" options="$4"
  "$NODE_BINARY" - "$platform" <<'NODE' | /usr/bin/plutil -convert xml1 -o "$options" -- - || return 1
const env = process.env
const mac = process.argv[2] === 'macos'
const prefix = mac ? 'NODEX_MACOS_' : 'NODEX_IOS_'
const bundle = env[prefix + 'BUNDLE_ID']
const profiles = {
  [bundle]: env[prefix + 'APP_PROFILE'],
  [bundle + '.PacketTunnel']: env[prefix + 'EXTENSION_PROFILE']
}
if (!mac) profiles[bundle + '.ConnectionControl'] = env.NODEX_IOS_CONTROL_PROFILE
console.log(JSON.stringify({
  method: mac ? 'developer-id' : 'release-testing', destination: 'export', signingStyle: 'manual',
  teamID: env.NODEX_TEAM_ID, signingCertificate: env[prefix + 'CERTIFICATE_SHA1'] || env[prefix + 'SIGN_IDENTITY'],
  provisioningProfiles: profiles
}))
NODE
  xcodebuild -exportArchive -archivePath "$archive" -exportPath "$output" -exportOptionsPlist "$options"
}
