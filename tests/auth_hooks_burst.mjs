// Bursts of sign-ins with an HTTP hook must not be refused: 3 times 64 at once with the default
// number of workers and a hook that takes 200 ms.
// Usage: node tests/auth_hooks_burst.mjs <program> [hook delay in ms]; database hooks_w, ports 8666 and 8667.
import http from 'node:http'; import { spawn } from 'node:child_process'; import fs from 'node:fs'
const [bin, d] = [process.argv[2], +(process.argv[3] ?? 200)]; let calls = 0
const recv = http.createServer((q, r) => { let b=''; q.on('data', x => b += x); q.on('end', () => { calls++; setTimeout(() => { r.setHeader('content-type','application/json'); r.end(JSON.stringify({ claims: JSON.parse(b).claims })) }, d) }) }).listen(8667)
const env = { ...process.env }; for (const l of fs.readFileSync(new URL('../tools/dev.env', import.meta.url),'utf8').split('\n')) { const m = l.match(/^(?:export )?([A-Z_0-9]+)=(.*)$/); if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g,'') }
Object.assign(env, { BLOODBASE_PORT: '8666', BLOODBASE_SUPERVISE: 'false', POSTGRES_DB: 'hooks_w', BLOODBASE_REQUIRE_APIKEY: 'false', JWT_SECRET: 'reallyreallyreallyreallyverysafe', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: d < 0 ? 'false' : 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'http://127.0.0.1:8667/h', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: 'v1,whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64') })
const srv = spawn(bin, [], { env, stdio: ['ignore','ignore','inherit'] }); const B = 'http://127.0.0.1:8666'
for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/health')).ok) break } catch {} await new Promise(r => setTimeout(r, 100)) }
const u = { email: `burst${Date.now()}@example.com`, password: 'correct horse 1' }, H = { 'content-type': 'application/json' }
const s = await fetch(B + '/auth/v1/signup', { method: 'POST', headers: H, body: JSON.stringify(u) }); await s.text()
const out = {}; const t = []; for (let k = 0; k < 3; k++) await Promise.all([...Array(64)].map(async () => { const t0 = Date.now(); const r = await fetch(B + '/auth/v1/token?grant_type=password', { method: 'POST', headers: H, body: JSON.stringify(u) }); await r.text(); out[r.status] = (out[r.status] ?? 0) + 1; t.push(Date.now() - t0) }))
t.sort((a, b) => a - b); console.log(`hook ${d} ms: sign-up ${s.status}, sign-ins ${JSON.stringify(out)}, median ${t[96]} ms, slowest ${t[191]} ms, calls ${calls}`); srv.kill(); recv.close()
const ok = s.status === 200 && out[200] === 192
console.log(ok ? '1/1 burst of sign-ins' : 'FAIL some sign-ins were refused'); process.exit(ok ? 0 : 1)
