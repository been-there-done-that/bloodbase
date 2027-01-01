// Resumable upload checks: node tests/storage_tus.mjs [port] [--official] [--phase all|create|finish]
import { createHash } from 'node:crypto'
import { writeFileSync, readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const PORT = Number(process.argv[2] ?? 8145)
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const A = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const B = process.argv.includes('--official') ? 'http://127.0.0.1:8133' : `http://127.0.0.1:${PORT}/storage/v1`
const phase = process.argv.includes('--phase') ? process.argv[process.argv.indexOf('--phase') + 1] : 'all'
const STATE = '/tmp/opencode/tus-restart.json'
const tag = Date.now().toString(36)
const b64 = s => Buffer.from(s).toString('base64')
const md5 = b => createHash('md5').update(b).digest('hex')
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 300))) }
const req = async (method, path, { key = S, headers = {}, body = null } = {}) => {
  const h = { ...(key ? { apikey: key, authorization: `Bearer ${key}` } : {}), 'tus-resumable': '1.0.0', ...headers }
  if (body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    h['content-type'] = h['content-type'] ?? 'application/json'
    body = JSON.stringify(body)
  }
  const r = await fetch(B + path, { method, headers: h, body, signal: AbortSignal.timeout(120000) })
  const text = await r.text()
  return { status: r.status, headers: r.headers, text }
}
const meta = o => Object.entries(o).map(([k, v]) => `${k} ${b64(v)}`).join(',')
const C = 'application/offset+octet-stream'

if (phase === 'all' || phase === 'create') {
  const bucket = `tus-${tag}`
  check('create bucket', (await req('POST', '/bucket', { body: { name: bucket, public: true } })).status === 200)
  // Creation, HEAD, PATCH in 6 MiB pieces, wrong offsets, metadata, path tricks.
  const chunk = 6 * 1024 * 1024
  const total = 20_000_000
  const content = Buffer.alloc(total)
  for (let i = 0; i < total; i++) content[i] = (i * 31 + 7) % 251
  const m = meta({ bucketName: bucket, objectName: 'big.bin', contentType: 'application/octet-stream', cacheControl: '3600' })
  const r1 = await req('POST', '/upload/resumable', { headers: { 'upload-length': '20000000', 'upload-metadata': m } })
  check('create 201 with Location', r1.status === 201 && !!r1.headers.get('location'), `${r1.status} ${r1.text}`)
  const loc = (r1.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  check('location under /upload/resumable/', loc.startsWith('/upload/resumable/'), loc)
  check('HEAD offset 0', (await req('HEAD', loc)).headers.get('upload-offset') === '0')
  check('missing tus version 412', (await fetch(B + loc, { method: 'HEAD', headers: { apikey: S, authorization: 'Bearer ' + S } })).status === 412)
  const bad64 = await req('POST', '/upload/resumable', { headers: { 'upload-length': '5', 'upload-metadata': 'bucketName !!!bad!!!,objectName YQ==' } })
  check('invalid base64 metadata 400', bad64.status === 400, `${bad64.status} ${bad64.text}`)
  const trick = meta({ bucketName: bucket, objectName: '../evil.txt' })
  const rTrick = await req('POST', '/upload/resumable', { headers: { 'upload-length': '5', 'upload-metadata': trick } })
  check('path trick refused', rTrick.status === 400, `${rTrick.status} ${rTrick.text}`)
  const huge = await req('POST', '/upload/resumable', { headers: { 'upload-length': '99999999999', 'upload-metadata': m } })
  check('above global limit 413', huge.status === 413, `${huge.status} ${huge.text}`)
  check('wrong offset 409', (await req('PATCH', loc, { headers: { 'content-type': C, 'upload-offset': '1' }, body: 'x' })).status === 409)
  const conc = await req('POST', '/upload/resumable', { headers: { 'upload-length': String(6 * 1024 * 1024), 'upload-metadata': meta({ bucketName: bucket, objectName: 'conc.bin' }) } })
  const concLoc = (conc.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  const pair = await Promise.all([
    req('PATCH', concLoc, { headers: { 'content-type': C, 'upload-offset': '0' }, body: Buffer.alloc(6 * 1024 * 1024, 65) }),
    req('PATCH', concLoc, { headers: { 'content-type': C, 'upload-offset': '0' }, body: Buffer.alloc(6 * 1024 * 1024, 66) })
  ])
  check('two PATCHes at once: one wins, one 409', pair.filter(x => x.status === 204).length === 1 && pair.filter(x => x.status === 409).length === 1,
    pair.map(x => `${x.status} ${x.headers.get('upload-offset')}`))
  check('HEAD offset after first piece', (await req('HEAD', loc)).headers.get('upload-offset') === '0')
  // Restart persistence: leave this upload half done for phase=finish.
  if (phase === 'create' && !process.argv.includes('--official')) {
    const first = await req('PATCH', loc, { headers: { 'content-type': C, 'upload-offset': '0' }, body: content.subarray(0, chunk) })
    check('first piece before restart', first.status === 204, `${first.status} ${first.text}`)
    writeFileSync(STATE, JSON.stringify({ bucket, loc }))
    console.log(`${ok}/${ok + bad} ok (create)`)
    process.exit(bad ? 1 : 0)
  }
  // Complete big upload in 6 MiB pieces.
  let offset = 0
  while (offset < total) {
    const end = Math.min(total, offset + chunk)
    const res = await req('PATCH', loc, { headers: { 'content-type': C, 'upload-offset': String(offset) }, body: content.subarray(offset, end) })
    check(`PATCH ${offset}-${end}`, res.status === 204 && res.headers.get('upload-offset') === String(end), `${res.status} ${res.text}`)
    offset = end
  }
  const got = await fetch(`${B}/object/public/${bucket}/big.bin`)
  const bytes = Buffer.from(await got.arrayBuffer())
  check('20 MB file is byte-exact', got.status === 200 && bytes.length === total && md5(bytes) === md5(content), `${got.status} ${bytes.length}`)
  check('ETag is quoted hex', /^"[0-9a-f]{32}(-\d+)?"$/.test(got.headers.get('etag') ?? ''), got.headers.get('etag'))
  check('cacheControl stored', /max-age=3600|3600/.test(got.headers.get('cache-control') ?? ''), got.headers.get('cache-control'))
  check('DELETE completed 409', (await req('DELETE', loc)).status === 409)
  // Creation-with-upload and endpoint OPTIONS.
  const cw = await req('POST', '/upload/resumable', { headers: { 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'cw.txt' }), 'content-type': C }, body: 'hello' })
  check('creation-with-upload 201', cw.status === 201 && cw.headers.get('upload-offset') === '5', `${cw.status} ${cw.text}`)
  check('creation-with-upload object', (await fetch(`${B}/object/public/${bucket}/cw.txt`)).status === 200)
  // DELETE an unfinished upload.
  const del = await req('POST', '/upload/resumable', { headers: { 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'del.txt' }) } })
  const delLoc = (del.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  check('DELETE unfinished 204', (await req('DELETE', delLoc)).status === 204)
  check('HEAD after DELETE 404', (await req('HEAD', delLoc)).status === 404)
  // Signed resumable upload.
  const su = await req('POST', `/object/upload/sign/${bucket}/signed.txt`, { body: { expiresIn: 3600 } })
  const token = JSON.parse(su.text).token ?? ''
  check('signed upload token', !!token, su.text)
  const sr = await req('POST', '/upload/resumable/sign', { headers: { 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'signed.txt' }), 'x-signature': token } })
  const sLoc = (sr.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  check('signed create 201', sr.status === 201 && sLoc.startsWith('/upload/resumable/sign/'), `${sr.status} ${sr.text}`)
  check('signed PATCH', (await req('PATCH', sLoc, { headers: { 'content-type': C, 'upload-offset': '0', 'x-signature': token }, body: 'hello' })).status === 204)
  check('signed upload object', (await fetch(`${B}/object/public/${bucket}/signed.txt`)).status === 200)
  // Permission is checked again at the end under the finishing caller's role.
  const own = await req('POST', '/upload/resumable', { headers: { 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'owner.txt' }) } })
  const ownLoc = (own.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  check('anon cannot finish another role upload', (await req('PATCH', ownLoc, { key: A, headers: { 'content-type': C, 'upload-offset': '0' }, body: 'owner' })).status >= 400)
  check('refused PATCH did not lose the upload', (await req('HEAD', ownLoc)).status === 200)
  check('service finishes its upload', (await req('PATCH', ownLoc, { headers: { 'content-type': C, 'upload-offset': '0' }, body: 'owner' })).status === 204)
  // Ownership follows whoever began the upload, not whoever sent the last piece.
  const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  const sub = 'tus-owner-' + tag
  const h = b64u({ alg: 'HS256', typ: 'JWT' }), p = b64u({ role: 'service_role', sub, iss: 'supabase', iat: 1700000000, exp: 4102444800 })
  const creatorKey = `${h}.${p}.${createHmac('sha256', 'reallyreallyreallyreallyverysafe').update(`${h}.${p}`).digest('base64url')}`
  const cr = await req('POST', '/upload/resumable', { key: creatorKey, headers: { 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'attrib.txt' }) } })
  const crLoc = (cr.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  const isOfficial = process.argv.includes('--official')
  const patchByOther = await req('PATCH', crLoc, { headers: { 'content-type': C, 'upload-offset': '0' }, body: 'five!' })
  const patchUnknown = await req('PATCH', '/upload/resumable/doesnotexist', { headers: { 'content-type': C, 'upload-offset': '0' }, body: 'five!' })
  if (!isOfficial) check('PATCH by another caller matches unknown id', patchByOther.status === patchUnknown.status, `${patchByOther.status} vs ${patchUnknown.status}`)
  if (!isOfficial) {
    check('creator finishes its upload', (await req('PATCH', crLoc, { key: creatorKey, headers: { 'content-type': C, 'upload-offset': '0' }, body: 'five!' })).status === 204)
    const ownerId = execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', 'storage_b', '-Atc',
      `select coalesce(owner_id, '') from storage.objects where bucket_id='${bucket}' and name='attrib.txt'`], { encoding: 'utf8' }).trim()
    check('upload belongs to whoever began it', ownerId === sub, ownerId)
  }
  // Cleanup.
  await req('POST', `/bucket/${bucket}/empty`)
  check('delete bucket', (await req('DELETE', `/bucket/${bucket}`)).status === 200)
}

if (phase === 'finish') {
  const { bucket, loc } = JSON.parse(readFileSync(STATE, 'utf8'))
  const chunk = 6 * 1024 * 1024
  const total = 20_000_000
  const content = Buffer.alloc(total)
  for (let i = 0; i < total; i++) content[i] = (i * 31 + 7) % 251
  const h = await req('HEAD', loc)
  check('HEAD survives restart', h.status === 200 && h.headers.get('upload-offset') === String(chunk), `${h.status} ${h.headers.get('upload-offset')}`)
  let offset = chunk
  while (offset < total) {
    const end = Math.min(total, offset + chunk)
    const res = await req('PATCH', loc, { headers: { 'content-type': C, 'upload-offset': String(offset) }, body: content.subarray(offset, end) })
    check(`PATCH after restart ${offset}`, res.status === 204, `${res.status} ${res.text}`)
    offset = end
  }
  const got = await fetch(`${B}/object/public/${bucket}/big.bin`)
  const bytes = Buffer.from(await got.arrayBuffer())
  check('restarted upload is byte-exact', got.status === 200 && md5(bytes) === md5(content), `${got.status} ${bytes.length}`)
  await req('POST', `/bucket/${bucket}/empty`)
  check('delete bucket', (await req('DELETE', `/bucket/${bucket}`)).status === 200)
}

if (phase === 'big60') {
  const bucket = `tus60-${tag}`
  check('create bucket', (await req('POST', '/bucket', { body: { name: bucket, public: true } })).status === 200)
  const total = 60 * 1024 * 1024
  const chunk = 6 * 1024 * 1024
  const content = Buffer.alloc(total)
  for (let i = 0; i < total; i++) content[i] = (i * 17 + 3) % 253
  const m = meta({ bucketName: bucket, objectName: 'huge.bin' })
  const r = await req('POST', '/upload/resumable', { headers: { 'upload-length': String(total), 'upload-metadata': m } })
  const loc = (r.headers.get('location') ?? '').replace(B, '').replace(`http://127.0.0.1:${PORT}/storage/v1`, '')
  check('create 60 MB 201', r.status === 201, `${r.status} ${r.text}`)
  for (let offset = 0; offset < total; offset += chunk) {
    const end = Math.min(total, offset + chunk)
    const res = await req('PATCH', loc, { headers: { 'content-type': C, 'upload-offset': String(offset) }, body: content.subarray(offset, end) })
    check(`PATCH 60MB ${offset}`, res.status === 204, `${res.status} ${res.text}`)
  }
  const got = await fetch(`${B}/object/public/${bucket}/huge.bin`)
  const bytes = Buffer.from(await got.arrayBuffer())
  check('60 MB is byte-exact', got.status === 200 && bytes.length === total && md5(bytes) === md5(content), `${got.status} ${bytes.length}`)
  await req('POST', `/bucket/${bucket}/empty`)
  check('delete bucket', (await req('DELETE', `/bucket/${bucket}`)).status === 200)
}

console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
