// SIGTERM ends the server also while PostgreSQL does not answer. Usage: node tests/stop_without_db.mjs [port]
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
const PORT = process.argv[2] || '8158', ROOT = new URL('..', import.meta.url).pathname
const sleep = ms => new Promise(r => setTimeout(r, ms))
const alive = pid => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')) } catch { return false } }
let failed = 0
for (const [name, extra, wait] of [['database reachable', [], 1500], ['nothing answers', ['POSTGRES_PORT=1'], 1500], ['nothing answers, after a while', ['POSTGRES_PORT=1'], 6000]]) {
  const r = spawnSync('sh', ['tools/dev.sh', PORT, 'BLOODBASE_SETUP=false', 'BLOODBASE_SUPERVISE=false', ...extra], { cwd: ROOT, encoding: 'utf8' })
  const pid = +r.stdout.trim().split('\n').pop()
  await sleep(wait)
  if (!pid || !alive(pid)) { failed++; console.log(`FAIL ${name}: the server did not start ${r.stderr.slice(0, 200)}`); continue }
  const t = Date.now(); process.kill(pid, 'SIGTERM')
  while (alive(pid) && Date.now() - t < 15000) await sleep(50)
  const ok = !alive(pid); if (!ok) { failed++; process.kill(pid, 'SIGKILL') }
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${ok ? `ended after ${Date.now() - t} ms` : 'still running after 15 s'}`)
}
console.log(failed ? `FAILED ${failed}` : 'ALL PASS'); process.exit(failed ? 1 : 0)
