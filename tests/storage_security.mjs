// What nobody may do, and what must survive: node tests/storage_security.mjs [port]. Uses its own buckets and removes them.
import { execFileSync } from 'node:child_process'
import net from 'node:net'
const port = process.argv[2] ?? 8145, base = `http://127.0.0.1:${port}/storage/v1`
const env = k => execFileSync('docker', ['exec', 'bloodbase-dev-storage', 'printenv', k]).toString().trim()
const S = env('SERVICE_KEY'), A = env('ANON_KEY'), tag = Date.now().toString(36), priv = `sec-priv-${tag}`, pub = `sec-pub-${tag}`
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 200))) }
const call = async (method, path, { key = S, body, headers = {} } = {}) => {
  const json = body !== undefined && !(body instanceof Uint8Array) && typeof body !== 'string'
  const r = await fetch(base + path, { method, headers: { ...(key ? { apikey: key, authorization: `Bearer ${key}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}), ...headers }, body: json ? JSON.stringify(body) : body, signal: AbortSignal.timeout(20000) })
  const text = await r.text(); let data; try { data = JSON.parse(text) } catch { data = text }
  return { status: r.status, data, text, headers: r.headers }
}
const raw = bytes => new Promise(done => { const s = net.connect(port, '127.0.0.1'); let b = ''; const t = setTimeout(() => { s.destroy(); done(b || 'timeout') }, 4000); s.on('data', d => b += d).on('close', () => { clearTimeout(t); done(b) }).on('error', e => done(e.code)); s.end(bytes) })
const txt = { 'content-type': 'text/plain' }
for (const [id, p] of [[priv, false], [pub, true]]) check('create ' + id, (await call('POST', '/bucket', { body: { id, name: id, public: p } })).status === 200)
check('service upload', (await call('POST', `/object/${priv}/a.txt`, { body: 'secret', headers: txt })).status === 200)
check('service upload public', (await call('POST', `/object/${pub}/a.txt`, { body: 'open', headers: txt })).status === 200)
// Without a policy the anon key gets nothing.
let r = await call('POST', `/object/upload/sign/${priv}/evil.txt`, { key: A, body: {} }); check('anon gets no upload token', r.status >= 400 && !/token/.test(r.text), r.text)
r = await call('POST', `/object/upload/sign/${priv}/a.txt`, { key: A, body: {}, headers: { 'x-upsert': 'true' } }); check('anon gets no overwrite token', r.status >= 400 && !/token/.test(r.text), r.text)
for (const [m, p, b] of [['POST', `/object/${priv}/x.txt`, 'x'], ['PUT', `/object/${priv}/a.txt`, 'x'], ['GET', `/object/${priv}/a.txt`], ['GET', `/object/authenticated/${priv}/a.txt`], ['GET', `/object/public/${priv}/a.txt`], ['GET', `/object/info/public/${priv}/a.txt`], ['GET', `/object/info/${priv}/a.txt`], ['HEAD', `/object/public/${priv}/a.txt`], ['DELETE', `/object/${priv}/a.txt`], ['DELETE', `/object/${pub}/a.txt`], ['POST', `/object/${pub}/x.txt`, 'x'], ['POST', `/object/sign/${priv}/a.txt`, { expiresIn: 60 }], ['POST', '/object/move', { bucketId: priv, sourceKey: 'a.txt', destinationKey: 'b.txt' }], ['POST', '/object/copy', { bucketId: priv, sourceKey: 'a.txt', destinationKey: 'b.txt' }], ['DELETE', `/bucket/${priv}`], ['POST', `/bucket/${priv}/empty`], ['PUT', `/bucket/${priv}`, { public: true }], ['POST', '/bucket', { id: 'x' + tag, name: 'x' + tag }]]) {
  r = await call(m, p, { key: A, body: b, headers: typeof b === 'string' ? txt : {} }); check(`anon ${m} ${p}`, r.status >= 400 && !r.text.includes('secret'), r.status + r.text)
}
r = await call('DELETE', `/object/${priv}`, { key: A, body: { prefixes: ['a.txt'] } }); check('anon bulk delete finds nothing', r.text === '[]' || r.status >= 400, r.text)
r = await call('POST', `/object/list/${priv}`, { key: A, body: { prefix: '' } }); check('anon list is empty', !r.text.includes('a.txt'), r.text)
check('the secret is still there', (await call('GET', `/object/${priv}/a.txt`)).text === 'secret')
check('public file without policies', (await call('GET', `/object/public/${pub}/a.txt`, { key: null })).text === 'open')
// Tokens hold for one path and one purpose.
r = await call('POST', `/object/upload/sign/${priv}/up.txt`, { body: {} }); const up = new URLSearchParams(r.data.url?.split('?')[1]).get('token'); check('service gets an upload token', !!up, r.text)
check('upload token for another name', (await call('PUT', `/object/upload/sign/${priv}/other.txt?token=${up}`, { key: null, body: 'x', headers: txt })).status >= 400)
check('upload token does not read', (await call('GET', `/object/sign/${priv}/up.txt?token=${up}`, { key: null })).status >= 400)
check('upload token works', (await call('PUT', `/object/upload/sign/${priv}/up.txt?token=${up}`, { key: null, body: 'signed', headers: txt })).status === 200)
r = await call('POST', `/object/sign/${priv}/a.txt`, { body: { expiresIn: 1 } }); const url = r.data.signedURL, tok = new URLSearchParams(url.split('?')[1]).get('token')
check('signed read', (await call('GET', url, { key: null })).text === 'secret')
check('signed for another name', (await call('GET', `/object/sign/${priv}/up.txt?token=${tok}`, { key: null })).status >= 400)
check('read token does not upload', (await call('PUT', `/object/upload/sign/${priv}/a.txt?token=${tok}`, { key: null, body: 'x', headers: txt })).status >= 400)
check('changed token', (await call('GET', `/object/sign/${priv}/a.txt?token=${tok.slice(0, -3)}AAA`, { key: null })).status >= 400)
await new Promise(r => setTimeout(r, 2200)); check('expired', (await call('GET', url, { key: null })).status >= 400)
// Names cannot leave their place.
for (const n of ['..%2f..%2fetc%2fpasswd', '%2e%2e/%2e%2e/etc/passwd', 'a%00b', '....//x']) { r = await call('GET', `/object/${priv}/${n}`); check('path ' + n, r.status >= 400 && !r.text.includes('root:'), r.text) }
// A refused move or a failed upload loses nothing.
r = await call('POST', '/object/move', { body: { bucketId: priv, sourceKey: 'a.txt', destinationKey: 'up.txt' } }); check('move onto a taken name', r.status >= 400, r.text)
check('both files intact', (await call('GET', `/object/${priv}/a.txt`)).text === 'secret' && (await call('GET', `/object/${priv}/up.txt`)).text === 'signed')
check('move', (await call('POST', '/object/move', { body: { bucketId: priv, sourceKey: 'up.txt', destinationKey: 'd/a b+&?.txt' } })).status === 200)
check('moved file reads', (await call('GET', `/object/${priv}/d/${encodeURIComponent('a b+&?.txt')}`)).text === 'signed')
// Parallel upserts leave one whole file.
const all = await Promise.all(Array.from({ length: 20 }, (_, i) => call('POST', `/object/${priv}/race.txt`, { body: String(i).padStart(2, '0').repeat(50000), headers: { ...txt, 'x-upsert': 'true' } })))
r = await call('GET', `/object/${priv}/race.txt`); check('20 upserts', all.every(x => x.status === 200) && r.text.length === 100000 && r.text === r.text.slice(0, 2).repeat(50000), all.map(x => x.status))
// Empty file, ranges, a cut body.
check('empty file', (await call('POST', `/object/${priv}/empty`, { body: '', headers: txt })).status === 200 && (await call('GET', `/object/${priv}/empty`)).text === '')
r = await call('GET', `/object/${priv}/a.txt`, { headers: { range: 'bytes=2-3' } }); check('range', r.status === 206 && r.text === 'cr', r.status + r.text)
check('range past the end', (await call('GET', `/object/${priv}/a.txt`, { headers: { range: 'bytes=99-' } })).status >= 400)
const form = '--b\r\nContent-Disposition: form-data; name="file"; filename="f"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b--\r\n'
for (let i = 0; i < form.length; i += 5) { const b = form.slice(0, i); await raw(`POST /storage/v1/object/${priv}/cut HTTP/1.1\r\nHost: x\r\nConnection: close\r\napikey: ${S}\r\nAuthorization: Bearer ${S}\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: ${b.length}\r\n\r\n${b}`) }
await call('POST', `/object/${pub}/x.svg`, { body: '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', headers: { 'content-type': 'image/svg+xml' } })
r = await call('GET', `/object/public/${pub}/x.svg`, { key: null }); check('svg cannot run scripts here', /sandbox/.test(r.headers.get('content-security-policy') ?? '') && r.headers.get('x-content-type-options') === 'nosniff')
for (const id of [priv, pub]) { await call('POST', `/bucket/${id}/empty`); check('delete ' + id, (await call('DELETE', `/bucket/${id}`)).status === 200) }
check('server alive', (await fetch(`http://127.0.0.1:${port}/health`)).ok)
console.log(`${ok}/${ok + bad} ok`); process.exit(bad ? 1 : 0)
