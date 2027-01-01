// PostgREST (port 8210) against ours (port 8211, program in BIN), both on the database bench-db built with setup.sql.
// node run.mjs [rounds] [seconds]. Servers take turns; order changes each round.
import { execFile, execFileSync } from 'node:child_process'; import fs from 'node:fs'; import { createHmac } from 'node:crypto'; import { promisify } from 'node:util'
const run = promisify(execFile), R = +(process.argv[2] || 5), S = +(process.argv[3] || 2), only = process.argv[4]
const b = o => Buffer.from(JSON.stringify(o)).toString('base64url'), h = b({ alg: 'HS256', typ: 'JWT' }) + '.' + b({ role: 'authenticated', sub: 'u7', exp: 2100000000 })
const jwt = h + '.' + createHmac('sha256', 'benchbenchbenchbenchbenchbenchbench1').update(h).digest('base64url')
const cg = n => '/sys/fs/cgroup/system.slice/docker-' + execFileSync('docker', ['inspect', n, '--format', '{{.Id}}'], { encoding: 'utf8' }).trim() + '.scope/cpu.stat'
const usage = f => +fs.readFileSync(f, 'utf8').match(/usage_usec (\d+)/)[1], db = cg('bench-db'), rest = cg('bench-rest')
const pid = execFileSync('pgrep', ['-nf', '^' + process.env.BIN], { encoding: 'utf8' }).trim()
const ours = () => { const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (+f[11] + +f[12]) * 1e4 }
const other = () => { let busy = 0; for (const l of fs.readFileSync('/proc/stat', 'utf8').split('\n')) { const m = l.match(/^cpu(\d+) (.*)/); if (m && +m[1] >= 8) { const v = m[2].split(' ').map(Number); busy += v[0] + v[1] + v[2] + v[5] + v[6] } } return busy * 1e4 }
const sides = { rest: ['http://127.0.0.1:8210', () => usage(rest)], ours: ['http://127.0.0.1:8211/rest/v1', ours] }
fs.writeFileSync('post.lua', 'wrk.method="POST" wrk.body=\'{"v":"x"}\' wrk.headers["Content-Type"]="application/json"')
const cases = [['one row, 1 client', '/big?id=eq.500000&select=id,name', 1], ['one row, 16 clients', '/big?id=eq.500000&select=id,name', 16], ['one row, 64 clients', '/big?id=eq.500000&select=id,name', 64],
  ['one row + joined row', '/big?id=eq.500000&select=id,name,grp(title)', 16], ['login token + row security', '/mine?select=id,v&limit=20', 16, ['-H', 'Authorization: Bearer ' + jwt]], ['newest 100 of 1M', '/big?select=id,name&order=id.desc&limit=100', 16],
  ['1000 rows', '/big?select=id,name&limit=1000', 16], ['20 rows + exact count', '/big?grp=eq.77&select=id,name&limit=20', 16, ['-H', 'Prefer: count=exact']], ['insert one row', '/ins', 16, ['-s', 'post.lua']]].filter(c => !only || c[0].includes(only))
const out = {}
for (let r = 0; r < R; r++) for (const [name, path, c, extra = []] of cases) for (const side of r % 2 ? ['ours', 'rest'] : ['rest', 'ours']) {
  const [base, cpu] = sides[side], c0 = cpu(), d0 = usage(db), o0 = other(), t = Date.now()
  const { stdout } = await run('taskset', ['-c', '6,7', 'wrk', '-t' + Math.min(2, c), '-c' + c, `-d${S}s`, '--latency', ...extra, base + path])
  const sec = (Date.now() - t) / 1000, n = +stdout.match(/(\d+) requests in/)[1], ms = p => { const m = stdout.match(new RegExp(`\\s${p}%\\s+([\\d.]+)(us|ms|s)`)); return +m[1] * { us: .001, ms: 1, s: 1000 }[m[2]] }
  ;((out[name] ??= {})[side] ??= []).push({ rps: +stdout.match(/Requests\/sec:\s+([\d.]+)/)[1], p50: ms(50), p99: ms(99), cpu: (cpu() - c0) / n, db: (usage(db) - d0) / n, other: (other() - o0) / 1e6 / sec, bad: +(stdout.match(/Non-2xx.*: (\d+)/)?.[1] ?? 0) })
}
const med = (l, k) => l.map(x => x[k]).sort((a, b) => a - b)[l.length >> 1], f = (x, d = 0) => x.toFixed(d).padStart(d ? 7 : 7)
console.log('case'.padEnd(28), 'side', '   req/s (min-max)        p50ms   p99ms  srv us/req  db us/req  other cores busy')
for (const [n, s] of Object.entries(out)) for (const side of ['rest', 'ours']) { const l = s[side], q = l.map(x => x.rps); console.log(n.padEnd(28), side, f(med(l, 'rps')), `(${Math.round(Math.min(...q))}-${Math.round(Math.max(...q))})`.padEnd(15), f(med(l, 'p50'), 2), f(med(l, 'p99'), 2), f(med(l, 'cpu')), '   ', f(med(l, 'db')), '   ', med(l, 'other').toFixed(1), l.some(x => x.bad) ? 'ERRORS' : '') }
fs.writeFileSync('last.json', JSON.stringify(out, null, 1))
