// The server is killed while a finished resumable upload is being stored: the client must be told to send
// the last piece again, and the file must arrive whole.
//   BIN=<binary> PORT=8467 node tests/storage_tus_crash.mjs   (database storage_b of the dev stack)
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
const BIN = process.env.BIN, PORT = Number(process.env.PORT ?? 8467), DIR = `/tmp/bloodbase-tus-crash-${PORT}`, B = `http://127.0.0.1:${PORT}/storage/v1`
const S = fs.readFileSync(new URL('storage_memory.mjs', import.meta.url), 'utf8').match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/)[0], H = { authorization: 'Bearer ' + S, apikey: S, 'tus-resumable': '1.0.0' }
const env = { ...process.env, POSTGRES_DB: 'storage_b', PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon', BLOODBASE_STORAGE_DIR: DIR, BLOODBASE_PORT: String(PORT), BLOODBASE_SUPERVISE: 'false' }
for (const l of fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8').split('\n')) { const m = l.match(/^(?:export )?([A-Z_0-9]+)=(.*)$/); if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2') }
let ok = 0, bad = 0, srv
const check = (n, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', n, String(seen).slice(0, 200))) }, wait = (ms) => new Promise((r) => setTimeout(r, ms)), b64 = (s) => Buffer.from(s).toString('base64')
const start = async () => { srv = spawn(BIN, [], { env, stdio: 'ignore' }); for (let i = 0; i < 50; i++) { if (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok, () => false)) return; await wait(100) } throw new Error('server does not start') }
const patch = (loc, at, body) => fetch(`http://127.0.0.1:${PORT}${loc}`, { method: 'PATCH', headers: { ...H, 'upload-offset': String(at), 'content-type': 'application/offset+octet-stream' }, body }).then((r) => r.status, () => 'gone')
const head = async (loc) => (await fetch(`http://127.0.0.1:${PORT}${loc}`, { method: 'HEAD', headers: H })).headers.get('upload-offset')
if (await fetch(`http://127.0.0.1:${PORT}/health`).then(() => true, () => false)) { console.log('port in use'); process.exit(2) }
process.on('exit', () => srv?.kill('SIGKILL')); setTimeout(() => { console.log('FAIL no end after 40 s'); process.exit(1) }, 40000).unref()
await start(); const bucket = 'crash' + Date.now()
await fetch(B + '/bucket', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ name: bucket }) })
const made = await fetch(B + '/upload/resumable', { method: 'POST', headers: { ...H, 'upload-length': '10', 'upload-metadata': `bucketName ${b64(bucket)},objectName ${b64('a.txt')}` } })
const loc = made.headers.get('location').replace(/^https?:\/\/[^/]+/, '')
check('first half', await patch(loc, 0, '12345') === 204)
const psql = spawn('docker', ['exec', '-i', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', 'storage_b', '-qAt'])
psql.stdin.write("begin; select 1 from storage.buckets where id = '" + bucket + "' for update; select 'locked';\n")
await new Promise((r) => psql.stdout.on('data', (d) => String(d).includes('locked') && r()))
const last = patch(loc, 5, '67890'); await wait(700)
check('a second piece meanwhile is refused', await patch(loc, 5, '67890') === 409)
check('deleting meanwhile is refused', (await fetch(`http://127.0.0.1:${PORT}${loc}`, { method: 'DELETE', headers: H })).status === 409)
srv.kill('SIGKILL'); check('the finish was cut', await last === 'gone', await last)
psql.stdin.end('rollback;\n'); await new Promise((r) => psql.once('exit', r)); await start()
const at = await head(loc); check('the client is told to send the last piece again', at === '5', at)
check('it is accepted', await patch(loc, Number(at), '1234567890'.slice(Number(at))) === 204)
const got = await (await fetch(`${B}/object/${bucket}/a.txt`, { headers: H })).text(); check('the file is whole', got === '1234567890', got)
const left = () => fs.readdirSync(DIR + '/.tus', { recursive: true }).filter((f) => /(^|\/)data$/.test(f))
check('no second copy stays', left().length === 0, left()); check('a finished upload still tells its offset', await head(loc) === '10', await head(loc))
const two = await fetch(B + '/upload/resumable', { method: 'POST', headers: { ...H, 'upload-length': '10', 'upload-metadata': `bucketName ${b64(bucket)},objectName ${b64('b.txt')}` } })
const loc2 = two.headers.get('location').replace(/^https?:\/\/[^/]+/, ''); await patch(loc2, 0, '12345'); for (const f of left()) fs.unlinkSync(DIR + '/.tus/' + f)
const lost = await patch(loc2, 5, '67890'); check('an upload whose data is gone is not filled with zeros', lost === 404 || lost === 400, lost)
check('and nothing is stored', (await fetch(`${B}/object/${bucket}/b.txt`, { headers: H })).status === 400)
srv.kill(); fs.rmSync(DIR, { recursive: true, force: true }); for (const x of ['.tus', '.s3mp', '.spool']) fs.rmSync(DIR + x, { recursive: true, force: true })
console.log(`${ok}/${ok + bad} ok`); process.exit(bad ? 1 : 0)
