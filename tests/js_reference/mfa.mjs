// MFA reference checks: TOTP enrollment, challenge, verify, AAL and unenroll.
import { signedIn, phone, totpCode, enrollTotp, verifiedTotpFactor } from './auth_helpers.mjs'

function method(m, fn, extra = {}) { return { method: m, kind: 'method', name: `${m} method`, ...extra, run: fn } }
function ex(m, name, fn, extra = {}) { return { method: m, kind: 'example', name, ...extra, run: fn } }
const SMS = { nc: 'no SMS provider in the local official stack' }

export const checks = [
  method('challenge', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    const f = await enrollTotp(s.c, 'm')
    return s.c.auth.mfa.challenge({ factorId: f.factorId })
  }),
  method('challengeAndVerify', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    const f = await enrollTotp(s.c, 'm')
    return s.c.auth.mfa.challengeAndVerify({ factorId: f.factorId, code: totpCode(f.secret) })
  }),
  method('enroll', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    return s.c.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'ref' })
  }),
  method('getAuthenticatorAssuranceLevel', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    return s.c.auth.mfa.getAuthenticatorAssuranceLevel()
  }),
  method('listFactors', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    await enrollTotp(s.c, 'm')
    return s.c.auth.mfa.listFactors()
  }),
  method('unenroll', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    const f = await enrollTotp(s.c, 'm')
    return s.c.auth.mfa.unenroll({ factorId: f.factorId })
  }),
  method('verify', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    const f = await enrollTotp(s.c, 'm')
    const ch = await s.c.auth.mfa.challenge({ factorId: f.factorId })
    return s.c.auth.mfa.verify({ factorId: f.factorId, challengeId: ch.data?.id, code: totpCode(f.secret) })
  }),

  ex('challenge', 'Create a challenge for a factor', async (ctx) => {
    const s = await signedIn(ctx, 'e1')
    const f = await enrollTotp(s.c, 'e1')
    return s.c.auth.mfa.challenge({ factorId: f.factorId })
  }),
  ex('challenge', 'Create a challenge for a phone factor', async (ctx) => {
    const s = await signedIn(ctx, 'e2')
    return s.c.auth.mfa.challenge({ factorId: '34e770dd-9ff9-416c-87fa-43b31d7ef225' })
  }, SMS),
  ex('challenge', 'Create a challenge for a phone factor (WhatsApp)', async (ctx) => {
    const s = await signedIn(ctx, 'e3')
    return s.c.auth.mfa.challenge({ factorId: '34e770dd-9ff9-416c-87fa-43b31d7ef225', channel: 'whatsapp' })
  }, SMS),
  ex('challengeAndVerify', 'Create and verify a challenge for a factor', async (ctx) => {
    const s = await signedIn(ctx, 'e4')
    const f = await enrollTotp(s.c, 'e4')
    return s.c.auth.mfa.challengeAndVerify({ factorId: f.factorId, code: totpCode(f.secret) })
  }),
  ex('enroll', 'Enroll a time-based, one-time password (TOTP) factor', async (ctx) => {
    const s = await signedIn(ctx, 'e5')
    const en = await s.c.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'your_friendly_name' })
    const challenge = await s.c.auth.mfa.challenge({ factorId: en.data?.id })
    return { en, challenge }
  }),
  ex('enroll', 'Enroll a Phone Factor', async (ctx) => {
    const s = await signedIn(ctx, 'e6')
    return s.c.auth.mfa.enroll({ factorType: 'phone', friendlyName: 'your_friendly_name', phone: phone(ctx, 'e6') })
  }, SMS),
  ex('getAuthenticatorAssuranceLevel', 'Get the AAL details of a session', async (ctx) => {
    const s = await signedIn(ctx, 'e7')
    return s.c.auth.mfa.getAuthenticatorAssuranceLevel()
  }),
  ex('getAuthenticatorAssuranceLevel', 'Get the AAL details for a specific JWT', async (ctx) => {
    const s = await signedIn(ctx, 'e8')
    return s.c.auth.mfa.getAuthenticatorAssuranceLevel(s.session.access_token)
  }),
  ex('unenroll', 'Unenroll a factor', async (ctx) => {
    const s = await signedIn(ctx, 'e9')
    const f = await verifiedTotpFactor(s.c, 'un')
    return s.c.auth.mfa.unenroll({ factorId: f.factorId })
  }),
  ex('verify', 'Verify a challenge for a factor', async (ctx) => {
    const s = await signedIn(ctx, 'e10')
    const f = await enrollTotp(s.c, 'e10')
    const ch = await s.c.auth.mfa.challenge({ factorId: f.factorId })
    return s.c.auth.mfa.verify({ factorId: f.factorId, challengeId: ch.data?.id, code: totpCode(f.secret) })
  }),
]
