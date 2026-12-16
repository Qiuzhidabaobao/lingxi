// Windows 发布机专用。私钥仅通过匿名管道传给当前账户的 DPAPI。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const publicPath = path.resolve(__dirname, '../src/main/update/publisher.json')
const manifestName = 'Lingxi-update.json'
const product = 'Qiuzhidabaobao/lingxi'
const [action, installer] = process.argv.slice(2)

function dpapi(operation, input) {
  if (process.platform !== 'win32') throw Error('签发需要 Windows 发布账户')
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const command = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$out=[System.Security.Cryptography.ProtectedData]::" + operation + "($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($out))"
  ].join(';')
  const result = spawnSync(exe, ['-NoProfile','-NonInteractive','-Command',command],
    { input: input.toString('base64'), windowsHide: true })
  if (result.status !== 0 || !result.stdout.length) throw Error('无法调用 Windows 密钥保护，请确认使用原发布账户')
  return Buffer.from(result.stdout.toString(), 'base64')
}

function privatePath() {
  return path.join(process.env.LOCALAPPDATA, 'LingxiSigning', 'release-ed25519.dpapi')
}

function init() {
  const keyFile = privatePath()
  if (fs.existsSync(publicPath) || fs.existsSync(keyFile)) throw Error('发布密钥已存在，拒绝覆盖')
  const pair = crypto.generateKeyPairSync('ed25519')
  const der = pair.privateKey.export({ format: 'der', type: 'pkcs8' })
  const encrypted = dpapi('Protect', der)
  der.fill(0)
  fs.mkdirSync(path.dirname(keyFile), { recursive: true })
  fs.writeFileSync(keyFile, encrypted, { flag: 'wx' })
  const pem = pair.publicKey.export({ format: 'pem', type: 'spki' })
  fs.writeFileSync(publicPath, JSON.stringify({ pem }, null, 2) + '\n', { flag: 'wx' })
  console.log('已创建独立发布密钥，公钥指纹 SHA-256', fingerprint(pair.publicKey))
}

function fingerprint(key) {
  return crypto.createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex')
}

async function run() {
  if (action === 'init') return init()
  if (!['sign', 'verify'].includes(action) || !installer) throw Error('用法：node scripts/release-sign.cjs sign|verify <安装包路径>')
  const name = path.basename(installer)
  const version = /^Lingxi-Setup-(\d+\.\d+\.\d+)\.exe$/.exec(name)?.[1]
  if (!version || (action === 'sign' && version !== require('../package.json').version)) throw Error('安装包名称或版本不符')
  const pub = crypto.createPublicKey(require(publicPath).pem)
  const file = path.join(path.dirname(installer), manifestName)
  const hash = crypto.createHash('sha256')
  let size = 0
  for await (const chunk of fs.createReadStream(installer)) {
    size += chunk.length
    hash.update(chunk)
  }
  const sha256 = hash.digest('hex')
  const payload = JSON.stringify({ product, name, version, size, sha256 })
  if (action === 'sign') {
    const der = dpapi('Unprotect', fs.readFileSync(privatePath()))
    const key = crypto.createPrivateKey({key: der, format: 'der', type: 'pkcs8'})
    der.fill(0)
    if (!crypto.createPublicKey(key).equals(pub)) throw Error('发布私钥不匹配')
    const signature = crypto.sign(null, Buffer.from(payload), key).toString('base64')
    fs.writeFileSync(file, JSON.stringify({payload, signature}, null, 2) + '\n', {flag:'wx'})
  }
  const signed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (signed.payload !== payload || !crypto.verify(null, Buffer.from(payload), pub, Buffer.from(signed.signature, 'base64'))) {
    throw Error('签名或安装包验证失败')
  }
  console.log('发布签名验证通过', name, sha256, '公钥指纹', fingerprint(pub))
}
run().catch(error => { console.error(error.message); process.exitCode = 1 })
