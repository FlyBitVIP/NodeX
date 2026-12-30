import { execFileSync, spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

// 标准输出按行传递构建环境变量，不包含口令和私钥。
const [platform, signingRoot] = process.argv.slice(2)
if (!['macos', 'ios'].includes(platform) || !signingRoot) throw new Error('请指定 macos 或 ios 及签名根目录')
const mac = platform === 'macos'
const directory = path.resolve(signingRoot, platform)
const config = JSON.parse(readFileSync(path.join(directory, 'config.json'), 'utf8'))
const required = key => {
  const value = config[key]
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`签名配置字段无效 ${key}`)
  return value.trim()
}
const team = required('teamId')
const bundle = required('bundleId')
const group = required('appGroup')
const fingerprint = required('certificateSHA1').toUpperCase()
const identity = required('signingIdentity')
const leaf = new X509Certificate(readFileSync(path.join(directory, mac ? 'mac-developer-id.cer' : 'ios-distribution.cer')))
const sha1 = certificate => certificate.fingerprint.replaceAll(':', '')
const kind = mac ? 'Developer ID Application:' : 'Apple Distribution:'
if (sha1(leaf) !== fingerprint || !identity.startsWith(kind) || !leaf.subject.split('\n').includes('CN=' + identity) ||
    !leaf.subject.split('\n').includes('OU=' + team) || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) {
  throw new Error(`${platform} 签名证书与配置不符或已过期`)
}
const keychain = path.join(homedir(), 'Library/Keychains', `nodex-${platform}-release.keychain-db`)
const login = path.join(homedir(), 'Library/Keychains/login.keychain-db')
// GUI 和 SSH 会话的钥匙串锁定状态相互独立。
const stored = spawnSync('/usr/bin/security', ['find-generic-password', '-s', `app.nodex.release.signing.${platform}`, '-a', fingerprint, '-w', login])
if (stored.status !== 0) throw new Error(`请先在发布用户下运行 bash scripts/import-apple-signing.sh ${platform} 并解锁登录钥匙串`)
const password = stored.stdout.toString().replace(/\r?\n$/, '')
stored.stdout.fill(0)
if (spawnSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychain], { stdio: 'ignore' }).status !== 0) {
  throw new Error(`无法解锁 ${platform} 发布钥匙串`)
}
const identities = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', keychain], { encoding: 'utf8' })
if (!identities.split('\n').some(line => line.includes(`${fingerprint} "${identity}"`))) {
  throw new Error(`请将 ${directory} 下的正式 .p12 导入发布用户的钥匙串，并解锁钥匙串`)
}

const prefix = mac ? 'NODEX_MACOS_' : 'NODEX_IOS_'
const environment = { NODEX_TEAM_ID: team, NODEX_APP_GROUP: group, [prefix + 'BUNDLE_ID']: bundle,
  [prefix + 'SIGN_IDENTITY']: identity, [prefix + 'CERTIFICATE_SHA1']: fingerprint }
const profiles = [['appProvisioningProfile', 'APP_PROFILE', bundle], ['extensionProvisioningProfile', 'EXTENSION_PROFILE', bundle + '.PacketTunnel']]
if (!mac) profiles.push(['controlProvisioningProfile', 'CONTROL_PROFILE', bundle + '.ConnectionControl'])
const xcodeProfiles = path.join(homedir(), 'Library/Developer/Xcode/UserData/Provisioning Profiles')
const checked = []
for (const [field, variable, target] of profiles) {
  const name = required(field)
  if (path.basename(name) !== name) throw new Error(`无效的描述文件名称 ${name}`)
  const suffix = mac ? '.provisionprofile' : '.mobileprovision'
  const source = path.join(directory, name + suffix)
  const xml = execFileSync('/usr/bin/security', ['cms', '-D', '-i', source])
  const extract = (key, format = 'raw') => execFileSync('/usr/bin/plutil', ['-extract', key, format, '-o', '-', '-'], { input: xml, encoding: 'utf8' }).trim()
  const entitlement = JSON.parse(extract('Entitlements', 'json'))
  const uuid = extract('UUID')
  const expiration = Date.parse(extract('ExpirationDate'))
  const certs = execFileSync('/usr/bin/plutil', ['-extract', 'DeveloperCertificates', 'xml1', '-o', '-', '-'], { input: xml, encoding: 'utf8' })
  const includesLeaf = [...certs.matchAll(/<data>([^<]+)<\/data>/g)].some(([, pem]) =>
    new X509Certificate(Buffer.from(pem, 'base64')).raw.equals(leaf.raw))
  // 宿主与扩展分别校验各自的 App ID、权限和签名证书。
  const appID = entitlement[mac ? 'com.apple.application-identifier' : 'application-identifier']
  const tunnel = mac ? 'packet-tunnel-provider-systemextension' : 'packet-tunnel-provider'
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(uuid) || extract('Name') !== name ||
      !Number.isFinite(expiration) || expiration <= Date.now() || !includesLeaf ||
      !JSON.parse(extract('TeamIdentifier', 'json')).includes(team) || appID !== team + '.' + target ||
      !entitlement['com.apple.security.application-groups']?.includes(group) ||
      (!target.endsWith('.ConnectionControl') && !entitlement['com.apple.developer.networking.networkextension']?.includes(tunnel)) ||
      (mac && target === bundle && entitlement['com.apple.developer.system-extension.install'] !== true) ||
      entitlement['get-task-allow'] === true || (!mac && !JSON.parse(extract('ProvisionedDevices', 'json')).length)) {
    throw new Error(`描述文件与发布目标不匹配或已过期 ${name} / ${target}`)
  }
  checked.push([source, path.join(xcodeProfiles, uuid + suffix)])
  environment[prefix + variable] = uuid
}
// 全部目标通过校验后，描述文件按 UUID 注册。
mkdirSync(xcodeProfiles, { recursive: true })
for (const [source, destination] of checked) {
  const data = readFileSync(source)
  try {
    if (readFileSync(destination).equals(data)) continue
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temporary = destination + '.' + process.pid
  writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, destination)
}
for (const [key, value] of Object.entries(environment)) console.log(key + '=' + value)
