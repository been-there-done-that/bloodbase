// The first minutes of a newcomer, with nothing but an image and deploy/compose.yml:
//   node tests/start.mjs [image]      (default ghcr.io/been-there-done-that/bloodbase:latest)
// Makes .env with `init`, starts the containers in a folder of its own, signs up a user, and
// checks tables, row security, files, the dashboard and that data survives a restart.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const image = process.argv[2] ?? 'ghcr.io/been-there-done-that/bloodbase:latest'
const port = Number(process.env.PORT ?? 8399)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodbase-start-'))
const project = 'bb-start-' + process.pid
let failed = 0, passed = 0
const check = (name, ok, more = '') => { ok ? passed++ : failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  ' + more}`) }
const run = (...args) => execFileSync('docker', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const compose = (...args) => run('compose', '-p', project, ...args)
const base = `http://127.0.0.1:${port}`
const ready = async () => {
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(base + '/health')).ok) return true } catch {}
    await new Promise(r => setTimeout(r, 250))
  }
  return false
}
try {
  const yml = fs.readFileSync(new URL('../deploy/compose.yml', import.meta.url), 'utf8')
  const line = /^( +image: )ghcr\.io\/been-there-done-that\/bloodbase:.*$/m
  check('the compose file names the published image', line.test(yml))
  fs.writeFileSync(path.join(dir, 'compose.yml'), yml.replace(line, `$1${image}`))
  const text = run('run', '--rm', image, 'init', '--url', base)
  fs.writeFileSync(path.join(dir, '.env'), text + `BLOODBASE_PUBLISH=127.0.0.1:${port}\n`, { mode: 0o600 })
  const env = Object.fromEntries(text.split('\n').filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  check('two files have different secrets', !run('run', '--rm', image, 'init').includes(env.JWT_SECRET))

  const t0 = Date.now()
  compose('up', '-d')
  check('it answers', await ready(), compose('logs', '--tail', '20'))
  console.log(`     ${((Date.now() - t0) / 1000).toFixed(1)} s from "up" to the first answer`)

  const call = async (method, url, key, body, token, more = {}) => {
    const raw = typeof body === 'string' || body === undefined
    const r = await fetch(base + url, { method, headers: { apikey: key, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(raw ? {} : { 'content-type': 'application/json' }), ...more }, body: raw ? body : JSON.stringify(body) })
    const t = await r.text()
    let json = null
    try { json = JSON.parse(t) } catch {}
    return { status: r.status, json, text: t, headers: r.headers }
  }
  const pub = env.SUPABASE_PUBLISHABLE_KEY, secret = env.SUPABASE_SECRET_KEY
  const made = await call('POST', '/pg/query', secret, { query: `
    create table public.notes (id bigint generated always as identity primary key,
      owner uuid not null default auth.uid() references auth.users (id), body text not null);
    alter table public.notes enable row level security;
    create policy own on public.notes for all to authenticated using (auth.uid() = owner) with check (auth.uid() = owner);` })
  check('a table and a policy', made.status === 200, `${made.status} ${made.text.slice(0, 200)}`)
  const ann = await call('POST', '/auth/v1/signup', pub, { email: 'ann@example.com', password: 'correct horse 1' })
  const ben = await call('POST', '/auth/v1/signup', pub, { email: 'ben@example.com', password: 'correct horse 2' })
  check('two users sign up', !!ann.json?.access_token && !!ben.json?.access_token, `${ann.status} ${ann.text.slice(0, 200)}`)
  let note
  for (let i = 0; i < 40; i++) { // the list of tables is read again in the background
    note = await call('POST', '/rest/v1/notes', pub, { body: 'hello' }, ann.json?.access_token, { prefer: 'return=representation' })
    if (note.status !== 404) break
    await new Promise(r => setTimeout(r, 250))
  }
  check('a user writes a row', note.status === 201 && note.json?.[0]?.body === 'hello', `${note.status} ${note.text.slice(0, 200)}`)
  const other = await call('GET', '/rest/v1/notes', pub, undefined, ben.json?.access_token)
  check('another user does not see it', other.status === 200 && other.json?.length === 0, other.text.slice(0, 200))
  const bucket = await call('POST', '/storage/v1/bucket', secret, { name: 'pictures', public: true })
  const up = await call('POST', '/storage/v1/object/pictures/a.txt', secret, 'a file', undefined, { 'content-type': 'text/plain' })
  const down = await fetch(base + '/storage/v1/object/public/pictures/a.txt')
  check('a file goes up and comes down', bucket.status === 200 && up.status === 200 && await down.text() === 'a file', `${bucket.status} ${up.status} ${up.text.slice(0, 200)}`)
  // Each of these needs room on the disk for unfinished work, and only /data can be written.
  const large = Buffer.alloc(9_000_000, 'large file ')
  const same = async name => Buffer.from(await (await fetch(`${base}/storage/v1/object/public/pictures/${name}`)).arrayBuffer()).equals(large)
  const sent = await fetch(base + '/storage/v1/object/pictures/large', { method: 'POST', headers: { apikey: secret, 'content-type': 'text/plain' }, body: large })
  check('a large file', sent.status === 200 && await same('large'), `${sent.status} ${await sent.text()}`)
  const meta = Object.entries({ bucketName: 'pictures', objectName: 'resumed', contentType: 'text/plain' }).map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`).join(',')
  const begun = await fetch(base + '/storage/v1/upload/resumable', { method: 'POST', headers: { apikey: secret, 'tus-resumable': '1.0.0', 'upload-length': String(large.length), 'upload-metadata': meta } })
  const where = begun.status === 201 ? base + new URL(begun.headers.get('location'), base).pathname : ''
  const piece = (from, to) => fetch(where, { method: 'PATCH', headers: { apikey: secret, 'tus-resumable': '1.0.0', 'upload-offset': String(from), 'content-type': 'application/offset+octet-stream' }, body: large.subarray(from, to) })
  check('a resumable upload in two pieces', !!where && (await piece(0, 5_000_000)).status === 204 && (await piece(5_000_000, large.length)).status === 204 && await same('resumed'), `${begun.status} ${await begun.text()}`)
  const copied = await call('POST', '/storage/v1/object/copy', secret, { bucketId: 'pictures', sourceKey: 'large', destinationKey: 'copied' })
  check('a copy', copied.status === 200 && await same('copied'), `${copied.status} ${copied.text.slice(0, 200)}`)
  const moved = await call('POST', '/storage/v1/object/move', secret, { bucketId: 'pictures', sourceKey: 'copied', destinationKey: 'moved' })
  check('a move', moved.status === 200 && await same('moved'), `${moved.status} ${moved.text.slice(0, 200)}`)
  const page = await fetch(base + '/')
  check('the dashboard is there', page.status === 200 && (page.headers.get('content-type') ?? '').includes('text/html'), String(page.status))

  // Nobody asks for anything now, so the processor must be free again.
  await new Promise(r => setTimeout(r, 2000))
  const busy = parseFloat(run('stats', '--no-stream', '--format', '{{.CPUPerc}}', compose('ps', '-q', 'bloodbase').trim()))
  check('idle after all that', busy < 25, `${busy}% of a core`)

  compose('down')
  compose('up', '-d')
  check('it answers after a new start', await ready())
  const again = await call('GET', '/rest/v1/notes', secret)
  const file = await fetch(base + '/storage/v1/object/public/pictures/a.txt')
  check('rows and files are still there', again.json?.length === 1 && await file.text() === 'a file', again.text.slice(0, 200))
  const user = compose('ps', '--format', '{{.Service}} {{.State}}')
  check('both containers run', /bloodbase running/.test(user) && /db running/.test(user), user)
} catch (e) {
  check('the test ran to its end', false, `${e.message}\n${e.stderr ?? ''}`)
  try { console.log(compose('logs', '--tail', '30')) } catch {}
} finally {
  try { compose('down', '-v') } catch (e) { console.log(`clean-up: ${e.message}`) }
  fs.rmSync(dir, { recursive: true, force: true })
}
console.log(`${passed}/${passed + failed} start checks`)
process.exit(failed ? 1 : 0)
