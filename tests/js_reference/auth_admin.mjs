// Auth admin reference checks: users, links, invites, factors and custom providers.
import { email, adminUser, signedIn, PASSWORD, phone, totpCode, enrollTotp } from './auth_helpers.mjs'

function method(m, fn, extra = {}) { return { method: m, kind: 'method', name: `${m} method`, ...extra, run: fn } }
function ex(m, name, fn, extra = {}) { return { method: m, kind: 'example', name, ...extra, run: fn } }
const MAIL = { nc: 'no mail delivery in the local official stack' }

function onlyOurs(res, tag) {
  if (!res?.data || !Array.isArray(res.data.users)) return res
  const users = res.data.users.filter(u => (u?.email || '').startsWith(tag)).sort((a, b) => String(a.email).localeCompare(String(b.email)))
  const d = { ...res.data, users }
  d.total = d.total > 0 ? '<total>' : 0
  delete d.nextPage
  delete d.lastPage
  return { ...res, data: d }
}

export const checks = [
  method('createProvider', async ({ mk }) =>
    mk('service').auth.admin.customProviders.createProvider({ provider_type: 'oidc', identifier: 'zz-jsref', name: 'ZZ', issuer: 'https://example.com' })),
  method('createUser', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.createUser({ email: email(ctx, 'm'), password: PASSWORD, email_confirm: true, user_metadata: { name: 'Ref' } })
  }),
  method('deleteFactor', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    const f = await enrollTotp(s.c, 'm')
    return s.admin.auth.admin.mfa.deleteFactor({ id: f.factorId, userId: s.authUser.id })
  }),
  method('deleteProvider', async ({ mk }) =>
    mk('service').auth.admin.customProviders.deleteProvider('zz-jsref')),
  method('deleteUser', async (ctx) => {
    const a = await adminUser(ctx, 'm')
    return a.admin.auth.admin.deleteUser(a.user.id)
  }),
  method('generateLink', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.generateLink({ type: 'magiclink', email: email(ctx, 'm') })
  }),
  method('getProvider', async ({ mk }) =>
    mk('service').auth.admin.customProviders.getProvider('zz-jsref')),
  method('getUserById', async (ctx) => {
    const a = await adminUser(ctx, 'm')
    return a.admin.auth.admin.getUserById(a.user.id)
  }),
  method('inviteUserByEmail', async (ctx) =>
    ctx.mk('service').auth.admin.inviteUserByEmail(email(ctx, 'm')), MAIL),
  method('listFactors', async (ctx) => {
    const a = await adminUser(ctx, 'm')
    return a.admin.auth.admin.mfa.listFactors({ userId: a.user.id })
  }),
  method('listProviders', async ({ mk }) =>
    mk('service').auth.admin.customProviders.listProviders()),
  method('listUsers', async (ctx) => {
    await adminUser(ctx, 'm1')
    await adminUser(ctx, 'm2')
    const r = await ctx.mk('service').auth.admin.listUsers({ perPage: 50 })
    return onlyOurs(r, ctx.tag)
  }),
  method('signOut', async (ctx) => {
    const s = await signedIn(ctx, 'm')
    return s.admin.auth.admin.signOut(s.session.access_token)
  }),
  method('updateProvider', async ({ mk }) =>
    mk('service').auth.admin.customProviders.updateProvider('zz-jsref', { name: 'ZZ2' })),
  method('updateUserById', async (ctx) => {
    const a = await adminUser(ctx, 'm')
    return a.admin.auth.admin.updateUserById(a.user.id, { user_metadata: { hello: 'world' } })
  }),

  ex('createUser', 'With custom user metadata', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.createUser({ email: email(ctx, 'e1'), password: PASSWORD, user_metadata: { name: 'Yoda' } })
  }),
  ex('createUser', 'Auto-confirm the user\'s email', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.createUser({ email: email(ctx, 'e2'), email_confirm: true })
  }),
  ex('createUser', 'Auto-confirm the user\'s phone number', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.createUser({ phone: phone(ctx, 'e3'), phone_confirm: true })
  }),
  ex('deleteFactor', 'Delete a factor for a user', async (ctx) => {
    const s = await signedIn(ctx, 'e1')
    const f = await enrollTotp(s.c, 'del')
    return s.admin.auth.admin.mfa.deleteFactor({ id: f.factorId, userId: s.authUser.id })
  }),
  ex('deleteUser', 'Removes a user', async (ctx) => {
    const a = await adminUser(ctx, 'e1')
    return a.admin.auth.admin.deleteUser(a.user.id)
  }),
  ex('generateLink', 'Generate a signup link', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.generateLink({ type: 'signup', email: email(ctx, 'e1'), password: PASSWORD })
  }),
  ex('generateLink', 'Generate an invite link', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.generateLink({ type: 'invite', email: email(ctx, 'e2') })
  }),
  ex('generateLink', 'Generate a magic link', async (ctx) => {
    const admin = ctx.mk('service')
    return admin.auth.admin.generateLink({ type: 'magiclink', email: email(ctx, 'e3') })
  }),
  ex('generateLink', 'Generate a recovery link', async (ctx) => {
    const a = await adminUser(ctx, 'e4')
    return a.admin.auth.admin.generateLink({ type: 'recovery', email: a.email })
  }),
  ex('generateLink', 'Generate links to change current email address', async (ctx) => {
    const a = await adminUser(ctx, 'e5')
    const cur = await a.admin.auth.admin.generateLink({ type: 'email_change_current', email: a.email, newEmail: email(ctx, 'e5new') })
    const nw = await a.admin.auth.admin.generateLink({ type: 'email_change_new', email: a.email, newEmail: email(ctx, 'e5new') })
    return { cur, nw }
  }),
  ex('getUserById', 'Fetch the user object using the access_token jwt', async (ctx) => {
    const a = await adminUser(ctx, 'e1')
    return a.admin.auth.admin.getUserById(a.user.id)
  }),
  ex('inviteUserByEmail', 'Invite a user', async (ctx) =>
    ctx.mk('service').auth.admin.inviteUserByEmail(email(ctx, 'e1')), MAIL),
  ex('listFactors', 'List all factors for a user', async (ctx) => {
    const a = await adminUser(ctx, 'e1')
    return a.admin.auth.admin.mfa.listFactors({ userId: a.user.id })
  }),
  ex('listUsers', 'Get a page of users', async (ctx) => {
    await adminUser(ctx, 'e1')
    await adminUser(ctx, 'e2')
    const r = await ctx.mk('service').auth.admin.listUsers()
    return onlyOurs(r, ctx.tag)
  }),
  ex('listUsers', 'Paginated list of users', async (ctx) => {
    await adminUser(ctx, 'e3')
    await adminUser(ctx, 'e4')
    const r = await ctx.mk('service').auth.admin.listUsers({ page: 1, perPage: 1000 })
    return onlyOurs(r, ctx.tag)
  }),
  ex('updateUserById', 'Example 1', async (ctx) => {
    const s = await signedIn(ctx, 'e1')
    const upd = await s.admin.auth.admin.updateUserById(s.authUser.id, { user_metadata: { preferences: { theme: 'dark' } } })
    const ref = await s.c.auth.refreshSession()
    return { upd, ref }
  }),
  ex('updateUserById', 'Updates a user\'s email', async (ctx) => {
    const a = await adminUser(ctx, 'e2')
    return a.admin.auth.admin.updateUserById(a.user.id, { email: email(ctx, 'e2new') })
  }),
  ex('updateUserById', 'Updates a user\'s password', async (ctx) => {
    const a = await adminUser(ctx, 'e3')
    return a.admin.auth.admin.updateUserById(a.user.id, { password: 'another password 9' })
  }),
  ex('updateUserById', 'Updates a user\'s metadata', async (ctx) => {
    const a = await adminUser(ctx, 'e4')
    return a.admin.auth.admin.updateUserById(a.user.id, { user_metadata: { hello: 'world' } })
  }),
  ex('updateUserById', 'Updates a user\'s app_metadata', async (ctx) => {
    const a = await adminUser(ctx, 'e5')
    return a.admin.auth.admin.updateUserById(a.user.id, { app_metadata: { plan: 'trial' } })
  }),
  ex('updateUserById', 'Confirms a user\'s email address', async (ctx) => {
    const a = await adminUser(ctx, 'e6', { email_confirm: false })
    return a.admin.auth.admin.updateUserById(a.user.id, { email_confirm: true })
  }),
  ex('updateUserById', 'Confirms a user\'s phone number', async (ctx) => {
    const admin = ctx.mk('service')
    const p = phone(ctx, 'e7')
    const cr = await admin.auth.admin.createUser({ phone: p, password: PASSWORD })
    const id = cr.data?.user?.id
    return admin.auth.admin.updateUserById(id, { phone_confirm: true })
  }),
  ex('updateUserById', 'Ban a user for 100 years', async (ctx) => {
    const a = await adminUser(ctx, 'e8')
    return a.admin.auth.admin.updateUserById(a.user.id, { ban_duration: '876000h' })
  }),
]
