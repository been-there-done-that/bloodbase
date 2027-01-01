// Shared auth fixtures for the reference checks.
import crypto from 'node:crypto'

export const PASSWORD = 'correct horse 1'

export function email(ctx, suffix = 'u') {
  return `${ctx.tag}_${suffix}@example.com`
}

export async function adminUser(ctx, suffix = 'u', extra = {}) {
  const emailAddr = email(ctx, suffix)
  const admin = ctx.mk('service')
  const create = await admin.auth.admin.createUser({ email: emailAddr, password: PASSWORD, email_confirm: true, ...extra })
  return { email: emailAddr, password: PASSWORD, admin, create, user: create.data?.user ?? create.data }
}

export async function signedIn(ctx, suffix = 'u', extra = {}) {
  const a = await adminUser(ctx, suffix, extra)
  const c = ctx.mk()
  const signIn = await c.auth.signInWithPassword({ email: a.email, password: a.password })
  return { ...a, c, signIn, session: signIn.data?.session, authUser: signIn.data?.user }
}

function b32decode(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0, val = 0
  const out = []
  for (const ch of String(s).replace(/=+$/, '').toUpperCase()) {
    const idx = alpha.indexOf(ch)
    if (idx < 0) return Buffer.alloc(0)
    val = (val << 5) | idx
    bits += 5
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8 }
  }
  return Buffer.from(out)
}

export function totpCode(secret, offset = 0) {
  const counter = Math.floor(Date.now() / 1000 / 30) + offset
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64BE(BigInt(counter))
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest()
  const o = h[h.length - 1] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0')
}

export async function enrollTotp(client, friendly = 'ref') {
  const en = await client.auth.mfa.enroll({ factorType: 'totp', friendlyName: friendly })
  const data = en.data
  return { en, factorId: data?.id, secret: data?.totp?.secret }
}

export async function verifiedTotpFactor(client, friendly = 'ref') {
  const e = await enrollTotp(client, friendly)
  const ch = await client.auth.mfa.challenge({ factorId: e.factorId })
  const ver = await client.auth.mfa.verify({ factorId: e.factorId, challengeId: ch.data?.id, code: totpCode(e.secret) })
  return { ...e, ch, ver }
}

export function phone(ctx, suffix = 'p') {
  let n = 0
  const s = `${ctx.tag}_${suffix}`
  for (let i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) % 90000000
  return '+1555' + String(n + 10000000).slice(0, 8)
}
