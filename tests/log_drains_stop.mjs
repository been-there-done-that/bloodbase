// The log entries since the last delivery must still arrive when the server is stopped.
// Usage: node tests/log_drains_stop.mjs <program>; database drains_w, ports 8688 and 8689.
import http from 'node:http'; import fs from 'node:fs'; import { spawn } from 'node:child_process'
const env = { ...process.env }; for (const l of fs.readFileSync(new URL('../tools/dev.env', import.meta.url),'utf8').split('\n')) { const m = l.match(/^(?:export )?([A-Z_0-9]+)=(.*)$/); if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g,'') }
let got = []; http.createServer((q, r) => { let b=''; q.on('data', x => b += x); q.on('end', () => { got.push(...JSON.parse(b)); r.end('ok') }) }).listen(8688)
const start = async (bin, port, extra = {}) => { const p = spawn(bin, [], { env: { ...env, BLOODBASE_PORT: port, BLOODBASE_SUPERVISE: 'false', POSTGRES_DB: 'drains_w', BLOODBASE_SETUP: 'false', ...extra }, stdio: 'ignore' }); for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break } catch {} await new Promise(r => setTimeout(r, 100)) } return p }
const wait = ms => new Promise(r => setTimeout(r, ms))
const c = await start(process.argv[2], 8689, { BLOODBASE_LOG_DRAIN_TYPE: 'http', BLOODBASE_LOG_DRAIN_URL: 'http://127.0.0.1:8688/' }); await wait(2600); got = []
for (let i = 0; i < 20; i++) await (await fetch(`http://127.0.0.1:8689/rest/v1/none${i}`)).text(); const t0 = Date.now(); c.kill('SIGTERM'); await new Promise(r => c.on('exit', r)); const n = [...Array(20).keys()].map(i => got.filter(e => e.path === `/rest/v1/none${i}`).length)
console.log(`stop right after 20 requests: arrived ${n.filter(x => x > 0).length}, twice ${n.filter(x => x > 1).length}, stop took ${Date.now() - t0} ms`)
const ok = n.every(x => x === 1)
console.log(ok ? '1/1 last delivery when stopping' : 'FAIL entries missing or sent twice'); process.exit(ok ? 0 : 1)
