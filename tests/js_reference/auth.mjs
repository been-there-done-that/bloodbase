// Auth reference checks: core auth methods and every example, plus passkey/OAuth namespaces.
import { email, adminUser, signedIn, PASSWORD, phone, totpCode, enrollTotp } from './auth_helpers.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
function method(m, fn, extra = {}) { return { method: m, kind: 'method', name: `${m} method`, ...extra, run: fn } }
function ex(m, name, fn, extra = {}) { return { method: m, kind: 'example', name, ...extra, run: fn } }
const MAIL = { nc: 'no mail delivery in the local official stack' }
const SMS = { nc: 'no SMS provider in the local official stack' }
const OAUTH = { nc: 'no OAuth provider configured in the local official stack' }
const PASSKEY = { nc: 'passkeys are disabled by the local official stack' }

async function eventsFor(setup, trigger) {
  const c = setup.client
  const evs = []
  const { data } = c.auth.onAuthStateChange((event, session) => {
    evs.push({ event, session: session ? { user_email: session.user?.email, token_type: session.token_type } : null })
  })
  await sleep(80)
  await trigger(c)
  await sleep(120)
  data?.subscription?.unsubscribe()
  return evs
}

async function signUpSignIn(ctx, suffix) {
  const a = await adminUser(ctx, suffix)
  const c = ctx.mk()
  const r = await c.auth.signInWithPassword({ email: a.email, password: a.password })
  return { client: c, a, r }
}

export const checks = [
  method('dispose', async ({ mk }) => { const c = mk(); return c.auth.dispose() }),
  method('exchangeCodeForSession', async ({ mk }) => mk().auth.exchangeCodeForSession('zz_jsref_bad_code')),
  method('getClaims', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.getClaims() }),
  method('getSession', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.getSession() }),
  method('getUser', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.getUser() }),
  method('getUserIdentities', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.getUserIdentities() }),
  method('initialize', async ({ mk }) => { const c = mk(); return typeof c.auth.initialize === 'function' ? await c.auth.initialize() : 'missing' }),
  method('linkIdentity', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.linkIdentity({ provider: 'github' }); }, OAUTH),
  method('onAuthStateChange', async ({ mk }) => { const c = mk(); const r = c.auth.onAuthStateChange(() => {}); r.data.subscription.unsubscribe(); return 'subscribed' }),
  method('reauthenticate', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.reauthenticate() }, MAIL),
  method('refreshSession', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.refreshSession() }),
  method('registerPasskey', async ({ mk }) => mk().auth.registerPasskey(), PASSKEY),
  method('resend', async ({ mk }) => mk().auth.resend({ type: 'signup', email: 'zz_jsref_none@example.com' }), MAIL),
  method('resetPasswordForEmail', async ({ mk }) => mk().auth.resetPasswordForEmail('zz_jsref_none@example.com'), MAIL),
  method('setSession', async (ctx) => {
    const s = await signUpSignIn(ctx, 'm')
    const c2 = ctx.mk()
    return c2.auth.setSession({ access_token: s.r.data.session.access_token, refresh_token: s.r.data.session.refresh_token })
  }),
  method('signInAnonymously', async ({ mk }) => mk().auth.signInAnonymously()),
  method('signInWithIdToken', async ({ mk }) => mk().auth.signInWithIdToken({ provider: 'google', token: 'zz-jsref-dummy' }), OAUTH),
  method('signInWithOAuth', async ({ mk }) => mk().auth.signInWithOAuth({ provider: 'github', options: { skipBrowserRedirect: true } })),
  method('signInWithOtp', async ({ mk }) => mk().auth.signInWithOtp({ email: 'zz_jsref_none@example.com' }), MAIL),
  method('signInWithPasskey', async ({ mk }) => mk().auth.signInWithPasskey(), PASSKEY),
  method('signInWithPassword', async (ctx) => {
    const a = await adminUser(ctx, 'm')
    const c = ctx.mk()
    return c.auth.signInWithPassword({ email: a.email, password: a.password })
  }),
  method('signInWithSSO', async ({ mk }) => mk().auth.signInWithSSO({ domain: 'example.com' }), { nc: 'no SSO provider configured in the local official stack' }),
  method('signInWithWeb3', async ({ mk }) => mk().auth.signInWithWeb3({ chain: 'ethereum', message: 'hello', signature: '0x00' }), { nc: 'no wallet or Web3 provider in the local stack' }),
  method('signOut', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.signOut() }),
  method('signUp', async (ctx) => { const c = ctx.mk(); return c.auth.signUp({ email: email(ctx, 'm'), password: PASSWORD }) }),
  method('startAutoRefresh', async ({ mk }) => { const c = mk(); c.auth.startAutoRefresh(); c.auth.stopAutoRefresh(); return 'started' }),
  method('stopAutoRefresh', async ({ mk }) => { const c = mk(); c.auth.stopAutoRefresh(); return 'stopped' }),
  method('unlinkIdentity', async (ctx) => {
    const s = await signUpSignIn(ctx, 'm')
    const ids = await s.client.auth.getUserIdentities()
    const ident = (ids.data?.identities || [])[0]
    return s.client.auth.unlinkIdentity(ident)
  }),
  method('updateUser', async (ctx) => { const s = await signUpSignIn(ctx, 'm'); return s.client.auth.updateUser({ data: { hello: 'world' } }) }),
  method('verifyOtp', async (ctx) => {
    const admin = ctx.mk('service')
    const em = email(ctx, 'm')
    const g = await admin.auth.admin.generateLink({ type: 'signup', email: em, password: PASSWORD })
    return ctx.mk().auth.verifyOtp({ email: em, token: g.data?.properties?.email_otp, type: 'email' })
  }),

  ex('dispose', 'Cleanup on React unmount', async ({ mk }) => { const c = mk(); return c.auth.dispose() }),
  ex('exchangeCodeForSession', 'Exchange Auth Code', async ({ mk }) => mk().auth.exchangeCodeForSession('zz_jsref_bad_code')),
  ex('exchangeCodeForSession', 'Exchange Auth Code for a specific flow (e.g. in a server-side callback handler)', async ({ mk }) =>
    mk().auth.exchangeCodeForSession('zz_jsref_bad_code', { flowId: 'zz_jsref_flow' })),
  ex('getClaims', 'Get JWT claims, header and signature', async (ctx) => { const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.getClaims() }),
  ex('getSession', 'Get the session data', async (ctx) => { const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.getSession() }),
  ex('getUser', 'Get the logged in user with the current existing session', async (ctx) => { const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.getUser() }),
  ex('getUser', 'Get the logged in user with a custom access token jwt', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e2')
    return ctx.mk().auth.getUser(s.r.data.session.access_token)
  }),
  ex('getUserIdentities', 'Returns a list of identities linked to the user', async (ctx) => { const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.getUserIdentities() }),
  ex('linkIdentity', 'Link an identity to a user', async (ctx) => { const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.linkIdentity({ provider: 'github' }) }, OAUTH),
  ex('onAuthStateChange', 'Listen to auth changes', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e1')
    const evs = await eventsFor({ client: s.client }, async c => { await c.auth.signInWithPassword({ email: s.a.email, password: s.a.password }) })
    return { events: evs.map(e => e.event) }
  }),
  ex('onAuthStateChange', 'Listen to sign out', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e2')
    const evs = await eventsFor({ client: s.client }, async c => { await c.auth.signOut() })
    return { events: evs.map(e => e.event) }
  }),
  ex('onAuthStateChange', 'Store OAuth provider tokens on sign in', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e3')
    const evs = await eventsFor({ client: s.client }, async c => { await c.auth.signInWithPassword({ email: s.a.email, password: s.a.password }) })
    return { hasProviderToken: false, events: evs.map(e => e.event) }
  }, OAUTH),
  ex('onAuthStateChange', 'Use React Context for the User\'s session', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e4')
    const holder = { session: null }
    const { data } = s.client.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') holder.session = null
      else if (session) holder.session = { email: session.user?.email, token_type: session.token_type }
    })
    await sleep(80)
    await s.client.auth.signInWithPassword({ email: s.a.email, password: s.a.password })
    await sleep(120)
    data.subscription.unsubscribe()
    return holder
  }),
  ex('onAuthStateChange', 'Listen to password recovery events', async (ctx) => {
    const c = ctx.mk()
    const evs = []
    const { data } = c.auth.onAuthStateChange(e => evs.push(e))
    await sleep(50)
    await c.auth.resetPasswordForEmail(email(ctx, 'e5'), { redirectTo: 'https://example.com/update-password' })
    await sleep(80)
    data.subscription.unsubscribe()
    return { events: evs }
  }, MAIL),
  ex('onAuthStateChange', 'Listen to sign in', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e6')
    const evs = await eventsFor({ client: s.client }, async c => { await c.auth.signInWithPassword({ email: s.a.email, password: s.a.password }) })
    return { events: evs.map(e => e.event) }
  }),
  ex('onAuthStateChange', 'Listen to token refresh', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e7')
    await sleep(60)
    const evs = await eventsFor({ client: s.client }, async c => { await c.auth.refreshSession() })
    return { events: evs.map(e => e.event) }
  }),
  ex('onAuthStateChange', 'Listen to user updates', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e8')
    const evs = await eventsFor({ client: s.client }, async c => { await c.auth.updateUser({ data: { hello: 'world' } }) })
    return { events: evs.map(e => e.event) }
  }),
  ex('reauthenticate', 'Send reauthentication nonce', async (ctx) => { const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.reauthenticate() }, MAIL),
  ex('refreshSession', 'Refresh session using the current session', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e1')
    return s.client.auth.refreshSession()
  }),
  ex('refreshSession', 'Refresh session using a refresh token', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e2')
    return ctx.mk().auth.refreshSession({ refresh_token: s.r.data.session.refresh_token })
  }),
  ex('resend', 'Resend an email signup confirmation', async ({ mk }) =>
    mk().auth.resend({ type: 'signup', email: 'zz_jsref_resend@example.com', options: { emailRedirectTo: 'https://example.com/welcome' } }), MAIL),
  ex('resend', 'Resend a phone signup confirmation', async (ctx) =>
    ctx.mk().auth.resend({ type: 'sms', phone: phone(ctx, 'e2') }), SMS),
  ex('resend', 'Resend email change email', async ({ mk }) =>
    mk().auth.resend({ type: 'email_change', email: 'zz_jsref_resend@example.com' }), MAIL),
  ex('resend', 'Resend phone change OTP', async (ctx) =>
    ctx.mk().auth.resend({ type: 'phone_change', phone: phone(ctx, 'e4') }), SMS),
  ex('resetPasswordForEmail', 'Reset password', async ({ mk }) =>
    mk().auth.resetPasswordForEmail('zz_jsref_reset@example.com', { redirectTo: 'https://example.com/update-password' }), MAIL),
  ex('resetPasswordForEmail', 'Reset password (React)', async ({ mk }) =>
    mk().auth.resetPasswordForEmail('zz_jsref_reset2@example.com'), MAIL),
  ex('setSession', 'Set the session', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e1')
    return ctx.mk().auth.setSession({ access_token: s.r.data.session.access_token, refresh_token: s.r.data.session.refresh_token })
  }),
  ex('signInAnonymously', 'Create an anonymous user', async ({ mk }) =>
    mk().auth.signInAnonymously({ options: { captchaToken: undefined } })),
  ex('signInAnonymously', 'Create an anonymous user with custom user metadata', async ({ mk }) =>
    mk().auth.signInAnonymously({ options: { data: { hello: 'world' } } })),
  ex('signInWithIdToken', 'Sign In using ID Token', async ({ mk }) =>
    mk().auth.signInWithIdToken({ provider: 'google', token: 'zz-jsref-dummy' }), OAUTH),
  ex('signInWithOAuth', 'Sign in using a third-party provider', async ({ mk }) =>
    mk().auth.signInWithOAuth({ provider: 'github', options: { skipBrowserRedirect: true } })),
  ex('signInWithOAuth', 'Sign in using a third-party provider with redirect', async ({ mk }) =>
    mk().auth.signInWithOAuth({ provider: 'github', options: { redirectTo: 'https://example.com/welcome', skipBrowserRedirect: true } })),
  ex('signInWithOAuth', 'Sign in with scopes and access provider tokens', async ({ mk }) =>
    mk().auth.signInWithOAuth({ provider: 'github', options: { scopes: 'repo gist notifications', skipBrowserRedirect: true } })),
  ex('signInWithOtp', 'Sign in with email', async ({ mk }) =>
    mk().auth.signInWithOtp({ email: 'zz_jsref_otp@example.com', options: { emailRedirectTo: 'https://example.com/welcome' } }), MAIL),
  ex('signInWithOtp', 'Sign in with SMS OTP', async (ctx) =>
    ctx.mk().auth.signInWithOtp({ phone: phone(ctx, 'e2') }), SMS),
  ex('signInWithOtp', 'Sign in with WhatsApp OTP', async (ctx) =>
    ctx.mk().auth.signInWithOtp({ phone: phone(ctx, 'e3'), options: { channel: 'whatsapp' } }), SMS),
  ex('signInWithPasskey', 'Sign in with Conditional UI (passkey autofill)', async ({ mk }) =>
    mk().auth.signInWithPasskey({ options: { mediation: 'conditional' } }), PASSKEY),
  ex('signInWithPassword', 'Sign in with email and password', async (ctx) => {
    const a = await adminUser(ctx, 'e1')
    return ctx.mk().auth.signInWithPassword({ email: a.email, password: a.password })
  }),
  ex('signInWithPassword', 'Sign in with phone and password', async (ctx) => {
    const admin = ctx.mk('service')
    const p = phone(ctx, 'e2')
    await admin.auth.admin.createUser({ phone: p, password: PASSWORD, phone_confirm: true })
    return ctx.mk().auth.signInWithPassword({ phone: p, password: PASSWORD })
  }),
  ex('signInWithPassword', 'Handling errors', async ({ mk }) =>
    mk().auth.signInWithPassword({ email: 'zz_jsref_missing@example.com', password: 'wrong-password' })),
  ex('signInWithSSO', 'Sign in with email domain', async ({ mk }) =>
    mk().auth.signInWithSSO({ domain: 'example.com' }), { nc: 'no SSO provider configured in the local official stack' }),
  ex('signInWithSSO', 'Sign in with provider UUID', async ({ mk }) =>
    mk().auth.signInWithSSO({ providerId: '21648a9d-8d5a-4555-a9d1-d6375dc14e92' }), { nc: 'no SSO provider configured in the local official stack' }),
  ex('signInWithWeb3', 'Sign in with Solana or Ethereum (Window API)', async ({ mk }) =>
    mk().auth.signInWithWeb3({ chain: 'ethereum', statement: 'I accept the Terms of Service at https://example.com/tos' }), { nc: 'no wallet or Web3 provider in the local stack' }),
  ex('signInWithWeb3', 'Sign in with Ethereum (Message and Signature)', async ({ mk }) =>
    mk().auth.signInWithWeb3({ chain: 'ethereum', message: 'zz-jsref', signature: '0x00' }), { nc: 'no wallet or Web3 provider in the local stack' }),
  ex('signInWithWeb3', 'Sign in with Solana (Brave)', async ({ mk }) =>
    mk().auth.signInWithWeb3({ chain: 'solana', statement: 'I accept the Terms of Service at https://example.com/tos' }), { nc: 'no wallet or Web3 provider in the local stack' }),
  ex('signInWithWeb3', 'Sign in with Solana (Wallet Adapter)', async ({ mk }) =>
    mk().auth.signInWithWeb3({ chain: 'solana', statement: 'I accept the Terms of Service at https://example.com/tos', wallet: {} }), { nc: 'no wallet or Web3 provider in the local stack' }),
  ex('signOut', 'Sign out of every device (global – default)', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.signOut()
  }),
  ex('signOut', 'Sign out only the current session (recommended for most apps)', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e2'); return s.client.auth.signOut({ scope: 'local' })
  }),
  ex('signOut', 'Sign out of all other sessions, keep the current one', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e3'); return s.client.auth.signOut({ scope: 'others' })
  }),
  ex('signUp', 'Sign up with an email and password', async (ctx) => {
    const c = ctx.mk(); return c.auth.signUp({ email: email(ctx, 'e1'), password: PASSWORD })
  }),
  ex('signUp', 'Sign up with a phone number and password (SMS)', async (ctx) => {
    const c = ctx.mk(); return c.auth.signUp({ phone: phone(ctx, 'e2'), password: PASSWORD, options: { channel: 'sms' } })
  }, SMS),
  ex('signUp', 'Sign up with a phone number and password (whatsapp)', async (ctx) => {
    const c = ctx.mk(); return c.auth.signUp({ phone: phone(ctx, 'e3'), password: PASSWORD, options: { channel: 'whatsapp' } })
  }, SMS),
  ex('signUp', 'Sign up with additional user metadata', async (ctx) => {
    const c = ctx.mk(); return c.auth.signUp({ email: email(ctx, 'e4'), password: PASSWORD, options: { data: { first_name: 'John', age: 27 } } })
  }),
  ex('signUp', 'Sign up with a redirect URL', async (ctx) => {
    const c = ctx.mk(); return c.auth.signUp({ email: email(ctx, 'e5'), password: PASSWORD, options: { emailRedirectTo: 'https://example.com/welcome' } })
  }),
  ex('startAutoRefresh', 'Start and stop auto refresh in React Native', async ({ mk }) => {
    const c = mk(); c.auth.startAutoRefresh(); c.auth.stopAutoRefresh(); return 'ok'
  }),
  ex('stopAutoRefresh', 'Start and stop auto refresh in React Native', async ({ mk }) => {
    const c = mk(); c.auth.startAutoRefresh(); c.auth.stopAutoRefresh(); return 'ok'
  }),
  ex('unlinkIdentity', 'Unlink an identity', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e1')
    const r = await s.client.auth.getUserIdentities()
    const ident = (r.data?.identities || [])[0]
    return s.client.auth.unlinkIdentity(ident)
  }),
  ex('updateUser', 'Update the email for an authenticated user', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e1'); return s.client.auth.updateUser({ email: email(ctx, 'new1') })
  }, MAIL),
  ex('updateUser', 'Update the phone number for an authenticated user', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e2'); return s.client.auth.updateUser({ phone: phone(ctx, 'new2') })
  }, SMS),
  ex('updateUser', 'Update the password for an authenticated user', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e3'); return s.client.auth.updateUser({ password: 'new password 2' })
  }),
  ex('updateUser', 'Update the user\'s metadata', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e4'); return s.client.auth.updateUser({ data: { hello: 'world' } })
  }),
  ex('updateUser', 'Update the user\'s password with a nonce', async (ctx) => {
    const s = await signUpSignIn(ctx, 'e5'); return s.client.auth.updateUser({ password: 'new password 2', nonce: '123456' })
  }, MAIL),
  ex('verifyOtp', 'Verify Signup One-Time Password (OTP)', async (ctx) => {
    const admin = ctx.mk('service')
    const em = email(ctx, 'v1')
    const g = await admin.auth.admin.generateLink({ type: 'signup', email: em, password: PASSWORD })
    return ctx.mk().auth.verifyOtp({ email: em, token: g.data?.properties?.email_otp, type: 'email' })
  }),
  ex('verifyOtp', 'Verify SMS One-Time Password (OTP)', async (ctx) =>
    ctx.mk().auth.verifyOtp({ phone: phone(ctx, 'v2'), token: '123456', type: 'sms' }), SMS),
  ex('verifyOtp', 'Verify Email Auth (Token Hash)', async (ctx) => {
    const admin = ctx.mk('service')
    const em = email(ctx, 'v3')
    const g = await admin.auth.admin.generateLink({ type: 'magiclink', email: em })
    return ctx.mk().auth.verifyOtp({ token_hash: g.data?.properties?.hashed_token, type: 'email' })
  }),

  // Passkey and OAuth admin/server namespaces exist in supabase-js but the local official stack disables them.
  method('passkey.delete', async ({ mk }) => mk().auth.passkey.delete({ passkeyId: 'zz_jsref' }), PASSKEY),
  method('passkey.list', async ({ mk }) => mk().auth.passkey.list(), PASSKEY),
  method('passkey.startAuthentication', async ({ mk }) => mk().auth.passkey.startAuthentication(), PASSKEY),
  method('passkey.startRegistration', async ({ mk }) => mk().auth.passkey.startRegistration(), PASSKEY),
  method('passkey.update', async ({ mk }) => mk().auth.passkey.update({ passkeyId: 'zz_jsref', friendlyName: 'x' }), PASSKEY),
  method('passkey.verifyAuthentication', async ({ mk }) => mk().auth.passkey.verifyAuthentication({}), PASSKEY),
  method('passkey.verifyRegistration', async ({ mk }) => mk().auth.passkey.verifyRegistration({}), PASSKEY),
  method('oauthAdmin.createClient', async ({ mk }) => mk('service').auth.admin.oauth.createClient({ client_name: 'x', redirect_uris: ['https://example.com'] }), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthAdmin.deleteClient', async ({ mk }) => mk('service').auth.admin.oauth.deleteClient('zz_jsref'), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthAdmin.getClient', async ({ mk }) => mk('service').auth.admin.oauth.getClient('zz_jsref'), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthAdmin.listClients', async ({ mk }) => mk('service').auth.admin.oauth.listClients(), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthAdmin.regenerateClientSecret', async ({ mk }) => mk('service').auth.admin.oauth.regenerateClientSecret('zz_jsref'), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthAdmin.updateClient', async ({ mk }) => mk('service').auth.admin.oauth.updateClient('zz_jsref', { client_name: 'y' }), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthServer.approveAuthorization', async ({ mk }) => mk().auth.oauth.approveAuthorization('zz_jsref'), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthServer.denyAuthorization', async ({ mk }) => mk().auth.oauth.denyAuthorization('zz_jsref'), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthServer.getAuthorizationDetails', async ({ mk }) => mk().auth.oauth.getAuthorizationDetails('zz_jsref'), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthServer.listGrants', async ({ mk }) => mk().auth.oauth.listGrants(), { nc: 'OAuth server is disabled in the local official stack' }),
  method('oauthServer.revokeGrant', async ({ mk }) => mk().auth.oauth.revokeGrant({ clientId: 'zz_jsref' }), { nc: 'OAuth server is disabled in the local official stack' }),
  method('passkeyAdmin.deletePasskey', async ({ mk }) => mk('service').auth.admin.passkey.deletePasskey({ userId: '00000000-0000-0000-0000-000000000000', passkeyId: 'zz_jsref' }), PASSKEY),
  method('passkeyAdmin.listPasskeys', async ({ mk }) => mk('service').auth.admin.passkey.listPasskeys({ userId: '00000000-0000-0000-0000-000000000000' }), PASSKEY),
]
