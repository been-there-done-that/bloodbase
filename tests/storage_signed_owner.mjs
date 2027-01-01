// Signed upload tokens carry `owner` from the user's JWT `sub`, and the uploaded object
// belongs to that user. Compare against the official server with --official.
//   node tests/storage_signed_owner.mjs [port] [--official]
import { createHmac } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const OFFICIAL = process.argv.includes('--official')
const PORT = OFFICIAL ? 8133 : Number(process.argv[2] ?? 8145)
const BASE = OFFICIAL ? `http://127.0.0.1:${PORT}` : `http://127.0.0.1:${PORT}/storage/v1`
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url')
const userJwt = sub => {
  const h = b64u({ alg: 'HS256', typ: 'JWT' }), p = b64u({ role: 'authenticated', iss: 'supabase', iat: 1700000000, exp: 4102444800, sub })
  return `${h}.${p}.${createHmac('sha256', 'reallyreallyreallyreallyverysafe').update(`${h}.${p}`).digest('base64url')}`
}
const api = async (method, path, { key = S, body, headers = {} } = {}) => {
  const json = body !== undefined && !(body instanceof Uint8Array) && typeof body !== 'string'
  const h = { ...(key ? { apikey: key, authorization: `Bearer ${key}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}), ...headers }
  const r = await fetch(BASE + path, { method, headers: h, body: json ? JSON.stringify(body) : body })
  return { status: r.status, text: await r.text() }
}
const DB = OFFICIAL ? 'storage_a' : 'storage_b'
const tag = Date.now().toString(36)
const bucket = `owner-${tag}`, sub = '11111111-2222-3333-4444-555555555555', key = 'owned.txt'
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 260))) }
const psql = sql => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', DB, '-q', '-c', sql], { encoding: 'utf8' })
try {
  check('create bucket', (await api('POST', '/bucket', { body: { name: bucket } })).status === 200)
  psql(`create policy p_own_${tag} on storage.objects for all to authenticated using (bucket_id = '${bucket}') with check (bucket_id = '${bucket}');`)
  const U = userJwt(sub)
  let r = await api('POST', `/object/upload/sign/${bucket}/${key}`, { key: U, body: {} })
  check('create signed upload as user', r.status === 200, r.status + ' ' + r.text)
  const tok = (JSON.parse(r.text).token ?? '')
  const claim = tok ? JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()) : {}
  check('token carries owner from sub', claim.owner === sub, JSON.stringify(claim))
  r = await api('PUT', `/object/upload/sign/${bucket}/${key}?token=${tok}`, { key: null, body: 'owned bytes', headers: { 'content-type': 'text/plain' } })
  check('signed upload works', r.status === 200, r.status + ' ' + r.text)
  const ownerId = (await import('node:child_process')).execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', DB, '-Atc',
    `select coalesce(owner_id, '') from storage.objects where bucket_id='${bucket}' and name='${key}'`], { encoding: 'utf8' }).trim()
  check('object belongs to token owner', ownerId === sub, ownerId)
  check('uploaded bytes exact', (await api('GET', `/object/${bucket}/${key}`)).text === 'owned bytes')
  // Service-role tokens carry no owner claim.
  r = await api('POST', `/object/upload/sign/${bucket}/svc.txt`, { body: {} })
  const svcClaim = JSON.parse(Buffer.from(JSON.parse(r.text).token.split('.')[1], 'base64url').toString())
  check('service token has no owner', !('owner' in svcClaim), JSON.stringify(svcClaim))
} catch (e) {
  check('signed owner run', false, e.stack)
} finally {
  psql(`drop policy if exists p_own_${tag} on storage.objects;`)
  await api('DELETE', `/bucket/${bucket}`)
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
