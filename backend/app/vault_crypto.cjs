// Use the OpenSSL-backed Node runtime shipped with Playwright. No secrets
// in argv, environment, diagnostic output or temporary plaintext files.
const crypto = require('node:crypto')
const fs = require('node:fs')
try {
  const {key, sid, origin, password, token} = JSON.parse(fs.readFileSync(0, 'utf8'))
  const raw = Buffer.from(key, 'base64')
  const aad = Buffer.from('TestFlowStudio/v2/' + JSON.stringify([sid, origin]))
  if (token === undefined) {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', raw, iv, {authTagLength: 16})
    cipher.setAAD(aad)
    const body = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()])
    process.stdout.write(Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64'))
  } else {
    const data = Buffer.from(token, 'base64')
    if (data.length < 28) throw new Error()
    const cipher = crypto.createDecipheriv('aes-256-gcm', raw, data.subarray(0, 12), {authTagLength: 16})
    cipher.setAAD(aad)
    cipher.setAuthTag(data.subarray(12, 28))
    const body = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()])
    process.stdout.write(body)
  }
} catch {
  process.exitCode = 1
}
