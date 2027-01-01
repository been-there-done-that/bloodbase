// Whole-system comparison with the official services: speed, delay, CPU, memory, threads, disk, connections, start.
// node stack.mjs <group,...> [rounds] [seconds]   groups: idle,start,auth,storage,meta,realtime,soak
// Settings: BIN=our program; for idle also OURS_PID (the server's child process) and OURS_DB (its database container); AUTH_C=auth container to use.
// Each side is counted from its own control group; servers on cores 3-5, database on 0-2, load on 6-7.
import { execFile, execFileSync, spawn } from 'node:child_process'; import fs from 'node:fs'; import { promisify } from 'node:util'
import { RawWS, ANON_KEY, SERVICE_KEY, sleep, token } from '../tests/realtime_lib.mjs'
const [groups, R = '5', S = '2'] = process.argv.slice(2), run = promisify(execFile), BIN = process.env.BIN, FILES = import.meta.dirname + '/files'
const sh = (c, ...a) => execFileSync(c, a, { encoding: 'utf8' }).trim()
const ins = (n, f) => sh('docker', 'inspect', '-f', f, n), ip = n => ins(n, '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
const D = { auth: process.env.AUTH_C ?? 'bloodbase-dev-auth', storage: 'bloodbase-dev-storage', meta: 'bloodbase-dev-meta', realtime: 'realtime-dev.bloodbase-dev-realtime', rest: 'bench-rest' }
const cgC = n => '/sys/fs/cgroup/system.slice/docker-' + ins(n, '{{.Id}}') + '.scope', rd = f => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }
const num = (t, k) => +(t.match(new RegExp(`^${k} (\\d+)`, 'm'))?.[1] ?? 0)
const snap = g => ({ cpu: num(rd(g + '/cpu.stat'), 'usage_usec'), anon: num(rd(g + '/memory.stat'), 'anon') / 1048576, mapped: num(rd(g + '/memory.stat'), 'file_mapped') / 1048576, threads: +rd(g + '/pids.current'), wr: [...rd(g + '/io.stat').matchAll(/wbytes=(\d+)/g)].reduce((a, m) => a + +m[1], 0) / 1048576 })
const DB = cgC('bloodbase-dev-db'), BDB = cgC('bench-db'), pgHost = ip('bloodbase-dev-db')
const psql = (db, q) => sh('docker', 'exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', db, '-qAtc', q)
const up = async (url, h = {}) => { const t = Date.now(); for (;;) { try { const r = await fetch(url, { headers: h }); await r.arrayBuffer(); if (r.status < 500) return Date.now() - t } catch {} if (Date.now() - t > 60000) throw new Error('not up ' + url); await sleep(3) } }
let started = []
const ours = async (port, env) => {
  const unit = `bbstack-${process.pid}-${port}`, t = Date.now()
  const base = { JWT_SECRET: 'reallyreallyreallyreallyverysafe', BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_PORT: port, POSTGRES_HOST: pgHost, POSTGRES_PORT: 5432, POSTGRES_PASSWORD: 'spec', BLOODBASE_STORAGE_DIR: FILES + '/s', PGRST_DB_ANON_ROLE: 'anon', PGRST_DB_SCHEMAS: 'public', ANON_KEY, SERVICE_ROLE_KEY: SERVICE_KEY, ...env }
  const p = spawn('systemd-run', ['--user', '--scope', '-q', '--unit', unit, '-p', 'MemoryMax=5G', 'taskset', '-c', '3-5', BIN], { env: { ...process.env, ...Object.fromEntries(Object.entries(base).map(([k, v]) => [k, String(v)])) }, stdio: ['ignore', fs.openSync(FILES + '/log-' + port, 'w'), 'inherit'] })
  started.push(p); await up(`http://127.0.0.1:${port}/health`)
  const pid = sh('sh', '-c', `ss -ltnp | grep ':${port} ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2`)
  return { url: 'http://127.0.0.1:' + port, port, ms: Date.now() - t, g: '/sys/fs/cgroup' + rd(`/proc/${pid}/cgroup`).trim().split('::')[1], stop: async () => { process.kill(+pid); await sleep(700) } }
}
const med = l => [...l].sort((a, b) => a - b)[l.length >> 1], pc = (l, p) => [...l].sort((a, b) => a - b)[Math.min(l.length - 1, Math.floor(l.length * p))], f = (x, d = 0) => x === undefined || Number.isNaN(x) ? '-' : x.toFixed(d)
const out = {}, rows = []
const watch = g => { let peak = 0; const t = setInterval(() => { peak = Math.max(peak, snap(g).anon) }, 100); return () => { clearInterval(t); return Math.max(peak, snap(g).anon) } }
const wrk = async (url, c, sec, extra) => { const { stdout: o } = await run('taskset', ['-c', '6,7', 'wrk', '-t' + Math.min(2, c), '-c' + c, `-d${sec}s`, '--timeout', '8s', '--latency', ...extra, url]); const ms = p => { const m = o.match(new RegExp(`\\s${p}%\\s+([\\d.]+)(us|ms|s)`)); return m ? +m[1] * { us: .001, ms: 1, s: 1000 }[m[2]] : NaN }; const b = o.match(/, ([\d.]+)(B|KB|MB|GB) read/); return { n: +o.match(/(\d+) requests in/)[1], rps: +o.match(/Requests\/sec:\s+([\d.]+)/)[1], p50: ms(50), p90: ms(90), p99: ms(99), mb: +b[1] * { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 }[b[2]], bad: +(o.match(/Non-2xx.*: (\d+)/)?.[1] ?? 0) + +(o.match(/timeout (\d+)/)?.[1] ?? 0) } }
const load = async (title, sides, db, cases) => {
  const res = {}; for (const [, path, c, extra = []] of cases) for (const s in sides) await wrk(sides[s].url + path, c, 1, extra) // warm-up
  for (let r = 0; r < +R; r++) for (const [name, path, c, extra = []] of cases) for (const s of r % 2 ? ['ours', 'official'] : ['official', 'ours']) {
    const a = snap(sides[s].g), d = snap(db), stop = watch(sides[s].g), w = await wrk(sides[s].url + (typeof path === 'string' ? path : path[s]), c, +S, extra), peak = stop(), b = snap(sides[s].g), e = snap(db)
    ;((res[name] ??= {})[s] ??= []).push({ ...w, cpu: (b.cpu - a.cpu) / w.n, dbcpu: (e.cpu - d.cpu) / w.n, peak, threads: b.threads, kb: w.mb * 1024 / w.n, wr: b.wr - a.wr })
  }
  out[title] = res
  for (const [n, s] of Object.entries(res)) for (const k of ['official', 'ours']) { const m = x => med(s[k].map(y => y[x])); rows.push([title + ': ' + n, k, f(m('rps')), f(m('p50'), 2), f(m('p90'), 2), f(m('p99'), 2), f(m('cpu')), f(m('dbcpu')), f(Math.max(...s[k].map(x => x.peak))), String(m('threads')), f(m('kb'), 1), String(s[k].reduce((a, x) => a + x.bad, 0))]) }
}
const J = { 'content-type': 'application/json' }, svc = { authorization: 'Bearer ' + SERVICE_KEY, apikey: SERVICE_KEY }
const hdr = h => Object.entries(h).flatMap(([k, v]) => ['-H', `${k}: ${v}`]), say = (...a) => console.log(...a)
const G = {
  async idle() {
    const set = { ...D, rest: 'bloodbase-dev-rest-base', studio: 'bloodbase-dev-studio', imgproxy: 'bloodbase-dev-imgproxy' }, g0 = Object.entries(set).map(([k, n]) => [k, cgC(n)])
    const pid = process.env.OURS_PID, us = '/proc/' + pid, tick = () => { const x = rd(us + '/stat').split(') ')[1].split(' '); return (+x[11] + +x[12]) * 1e4 }
    const a = g0.map(([, g]) => snap(g)), t0 = tick(), T = Date.now(); await sleep(20000); const sec = (Date.now() - T) / 1000
    let mem = 0, cpu = 0, th = 0; out.idle = {}
    g0.forEach(([k, g], i) => { const b = snap(g), c = (b.cpu - a[i].cpu) / 1e4 / sec; mem += b.anon; cpu += c; th += b.threads; out.idle[k] = { mem: b.anon, cpu: c, threads: b.threads }; say(`idle ${k.padEnd(12)} ${f(b.anon)} MB  ${f(c, 2)}% of a core  ${b.threads} threads`) })
    const st = rd(us + '/status'), my = num(st.replace(/:\s+/g, ' '), 'RssAnon') / 1024, mc = (tick() - t0) / 1e4 / sec, mt = num(st.replace(/:\s+/g, ' '), 'Threads')
    out.idle.total = { mem, cpu, th }; out.idle.ours = { mem: my, cpu: mc, threads: mt }
    say(`idle official together: ${f(mem)} MB, ${f(cpu, 2)}% of a core, ${th} threads (no gateway, which Supabase also needs)`); say(`idle ours, everything:  ${f(my, 1)} MB, ${f(mc, 2)}% of a core, ${mt} threads`)
    for (const d of ['auth_a', 'storage_a', 'meta_a', 'realtime_a']) say(`connections official ${d}: ${psql('postgres', `select count(*) from pg_stat_activity where datname='${d}'`)}`)
    if (process.env.OURS_DB) say('connections ours, everything:', sh('docker', 'exec', process.env.OURS_DB, 'psql', '-U', 'postgres', '-Atc', "select count(*) from pg_stat_activity where backend_type='client backend' and pid<>pg_backend_pid()"))
    say(`program size: ours ${f(fs.statSync(BIN).size / 1048576, 1)} MB`)
  },
  async start() {
    const paths = { auth: ':9999/health', storage: ':5000/status', meta: ':8080/health', rest: null, realtime: ':4000/healthcheck' }; out.start = {}
    for (const [k, p] of Object.entries(paths)) { const l = []; for (let i = 0; i < 2; i++) { sh('docker', 'stop', '-t', '5', D[k]); const t = Date.now(); sh('docker', 'start', D[k]); await up(k === 'rest' ? 'http://127.0.0.1:8210/big?limit=1' : 'http://' + ip(D[k]) + p); l.push(Date.now() - t) } out.start[k] = l; say(`start ${k}: ${l.join(', ')} ms (with the container)`) }
    const l = []; for (let i = 0; i < 5; i++) { const o = await ours(8471, { POSTGRES_DB: 'auth_b' }); l.push(o.ms); await o.stop() } out.start.ours = l; say(`start ours: ${l.join(', ')} ms`)
  },
  async auth() {
    const o = await ours(8472, { POSTGRES_DB: 'zz_bm_auth', GOTRUE_MAILER_AUTOCONFIRM: 'true' }), sides = { official: { url: 'http://' + ip(D.auth) + ':9999', g: cgC(D.auth) }, ours: { ...o, url: o.url + '/auth/v1' } }, user = { email: 'zz-bench@example.com', password: 'bench-password-1' }, t = {}, del = async () => { for (const d of ['auth_a', 'zz_bm_auth']) psql(d, "delete from auth.users where email='zz-bench@example.com'") }
    await del(); for (const k in sides) { await fetch(sides[k].url + '/signup', { method: 'POST', headers: { ...J, apikey: ANON_KEY }, body: JSON.stringify(user) }); const r = await (await fetch(sides[k].url + '/token?grant_type=password', { method: 'POST', headers: { ...J, apikey: ANON_KEY }, body: JSON.stringify(user) })).json(); if (!r.access_token) throw new Error(k + JSON.stringify(r)); t[k] = r.access_token }
    say('password cost:', psql('auth_a', "select left(encrypted_password,7) from auth.users where email='zz-bench@example.com'"), psql('zz_bm_auth', "select left(encrypted_password,7) from auth.users where email='zz-bench@example.com'"))
    fs.writeFileSync(FILES + '/login.lua', `wrk.method="POST" wrk.body='${JSON.stringify(user)}' wrk.headers["Content-Type"]="application/json" wrk.headers["apikey"]="${ANON_KEY}"`)
    fs.writeFileSync(FILES + '/me.lua', `wrk.headers["apikey"]="${ANON_KEY}" local t={} function init(a) wrk.headers["Authorization"]="Bearer "..(wrk.port=="9999" and "${t.official}" or "${t.ours}") end`)
    await load('login', sides, DB, [['password sign-in', '/token?grant_type=password', 8, ['-s', FILES + '/login.lua']], ['who am I', '/user', 16, ['-s', FILES + '/me.lua']]]); await del(); await o.stop()
  },
  async storage() {
    const o = await ours(8473, { POSTGRES_DB: 'zz_bm_storage' }), sides = { official: { url: 'http://' + ip(D.storage) + ':5000', g: cgC(D.storage) }, ours: { ...o, url: o.url + '/storage/v1' } }, b = 'zz_bench'
    const wipe = async u => { for (let i = 0; i < 400; i++) { const l = await (await fetch(u + '/object/list/' + b, { method: 'POST', headers: { ...svc, ...J }, body: JSON.stringify({ prefix: 'u', limit: 1000 }) })).json(); if (!Array.isArray(l) || !l.length) break; await fetch(u + '/object/' + b, { method: 'DELETE', headers: { ...svc, ...J }, body: JSON.stringify({ prefixes: l.map(x => (x.id ? 'u/' : 'u/') + x.name) }) }) } await fetch(u + '/bucket/' + b + '/empty', { method: 'POST', headers: { ...svc, ...J }, body: '{}' }); await fetch(u + '/bucket/' + b, { method: 'DELETE', headers: { ...svc, ...J }, body: '{}' }) }
    for (const k in sides) { const u = sides[k].url; await wipe(u); let r = await fetch(u + '/bucket', { method: 'POST', headers: { ...svc, ...J }, body: JSON.stringify({ id: b, name: b, public: true }) }); if (!r.ok) throw new Error(k + await r.text()); for (const [n, z] of [['small.bin', 10240], ['big.bin', 10485760]]) { r = await fetch(`${u}/object/${b}/${n}`, { method: 'POST', headers: { ...svc, 'content-type': 'application/octet-stream' }, body: Buffer.alloc(z, 7) }); if (!r.ok) throw new Error(k + await r.text()) } await Promise.all(Array.from({ length: 200 }, (_, i) => fetch(`${u}/object/${b}/l/${i}.txt`, { method: 'POST', headers: { ...svc, 'content-type': 'text/plain' }, body: 'x' }).then(x => x.text()))) }
    fs.writeFileSync(FILES + '/up.lua', `local id=0 function setup(t) id=id+1 t:set("tid",id) end function init(a) n=0 math.randomseed(os.time()*7+tid) run=math.random(1,1e9) body=string.rep("x",10240) end function request() n=n+1 return wrk.format("POST","${''}"..wrk.path.."/u/"..run.."-"..tid.."-"..n..".bin",{["Authorization"]="Bearer ${SERVICE_KEY}",["Content-Type"]="application/octet-stream"},body) end`)
    fs.writeFileSync(FILES + '/list.lua', `wrk.method="POST" wrk.body='{"prefix":"l","limit":100}' wrk.headers["Content-Type"]="application/json" wrk.headers["Authorization"]="Bearer ${SERVICE_KEY}"`)
    await load('files', sides, DB, [['download 10 KB', `/object/public/${b}/small.bin`, 16], ['download 10 MB', `/object/public/${b}/big.bin`, 4], ['list 100 files', `/object/list/${b}`, 16, ['-s', FILES + '/list.lua']], ['upload 10 KB', `/object/${b}`, 16, ['-s', FILES + '/up.lua']]])
    for (const k in sides) await wipe(sides[k].url); await o.stop()
  },
  async meta() {
    const o = await ours(8474, { POSTGRES_DB: 'zz_bm_meta' }), sides = { official: { url: 'http://' + ip(D.meta) + ':8080', g: cgC(D.meta) }, ours: { ...o, url: o.url + '/pg' } }
    await load('admin', sides, DB, [['list tables with columns', '/tables?include_columns=true', 4, hdr(svc)], ['run select 1', '/query', 8, ['-s', (fs.writeFileSync(FILES + '/q.lua', `wrk.method="POST" wrk.body='{"query":"select 1 as a"}' wrk.headers["Content-Type"]="application/json" wrk.headers["apikey"]="${SERVICE_KEY}" wrk.headers["Authorization"]="Bearer ${SERVICE_KEY}"`), FILES + '/q.lua')]]]); await o.stop()
  },
  async realtime() {
    const o = await ours(8475, { POSTGRES_DB: 'realtime_b' }), off = +ins(D.realtime, '{{(index (index .NetworkSettings.Ports "4000/tcp") 0).HostPort}}')
    const sides = { official: { port: off, wsPath: '/socket/websocket', g: cgC(D.realtime), db: 'realtime_a' }, ours: { port: o.port, wsPath: '/realtime/v1/socket/websocket', g: o.g, db: 'realtime_b' } }; out.realtime = {}
    for (const k in sides) psql(sides[k].db, 'truncate public.rt_bench')
    for (let r = 0; r < 3; r++) for (const k of r % 2 ? ['ours', 'official'] : ['official', 'ours']) {
      const s = sides[k], N = 150, m0 = snap(s.g), cs = [], t0 = Date.now(), lat = [], ch = []; let joined = 0, subs = 0
      for (let i = 0; i < N; i++) { const c = new RawWS(s, { key: i < 20 ? SERVICE_KEY : ANON_KEY }); await c.connect(); cs.push(c); c.onMessage = m => { c.messages.length = 0; c.rawMessages.length = 0; if (m.event === 'phx_reply' && m.ref === '1' && m.payload?.status === 'ok') joined++; if (m.event === 'system' && m.payload?.extension === 'postgres_changes' && m.payload?.status === 'ok') subs++; if (m.event === 'broadcast') lat.push(performance.now() - m.payload.payload.t); if (m.event === 'postgres_changes') ch.push(performance.now() - at[+m.payload.data.record.name]) }; c.push('1', 'realtime:bench' + r + (i < 20 ? 'p' : ''), 'phx_join', { config: { broadcast: { self: false }, ...(i < 20 ? { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'rt_bench' }] } : {}) } }); if (i % 10 === 9) await sleep(60) }
      const at = []; for (let i = 0; i < 100 && (joined < N || subs < 20); i++) await sleep(100); const tj = Date.now() - t0; await sleep(1000)
      const m1 = snap(s.g), d1 = snap(DB), T = Date.now(); for (let i = 0; i < 160; i++) { cs[20].push('b' + i, 'realtime:bench' + r, 'broadcast', { type: 'broadcast', event: 'x', payload: { t: performance.now(), text: 'hello'.repeat(20) } }); await sleep(Math.max(0, T + (i + 1) * 20 - Date.now())) } await sleep(700)
      const m2 = snap(s.g), d2 = snap(DB), p = spawn('docker', ['exec', '-i', 'bloodbase-dev-db', 'psql', '-q', '-U', 'supabase_admin', '-d', s.db], { stdio: ['pipe', 'ignore', 'inherit'] }); await sleep(400)
      for (let i = 0; i < 40; i++) { at[i] = performance.now(); p.stdin.write(`insert into public.rt_bench(name) values ('${i}');\n`); await sleep(60) } await sleep(900); p.stdin.end()
      ;(out.realtime[k] ??= []).push({ joined, subs, tj, perConn: (m1.anon - m0.anon) * 1024 / N, mem: m1.anon, got: lat.length / (129 * 160), b50: pc(lat, .5), b99: pc(lat, .99), cpu: (m2.cpu - m1.cpu) / Math.max(1, lat.length), dbcpu: (d2.cpu - d1.cpu) / 1e6, c50: pc(ch, .5), c99: pc(ch, .99), cgot: ch.length / 800 }); cs.forEach(c => c.terminate()); await sleep(1200)
    }
    for (const k in out.realtime) { const m = (x, d = 1) => f(med(out.realtime[k].map(y => y[x])), d); say(`realtime ${k.padEnd(8)} joined ${m('joined', 0)}/150 in ${m('tj', 0)} ms, memory with 150 clients ${m('mem')} MB | message to 129 clients: arrived ${f(med(out.realtime[k].map(y => y.got)) * 100, 1)}%, p50 ${m('b50', 2)} ms, p99 ${m('b99', 2)} ms, CPU ${m('cpu')} us each | table change to 20: arrived ${f(med(out.realtime[k].map(y => y.cgot)) * 100, 1)}%, p50 ${m('c50')} ms, p99 ${m('c99')} ms`) }
    for (const k in sides) psql(sides[k].db, 'truncate public.rt_bench'); await o.stop()
  },
  async soak() {
    const o = await ours(8476, { POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: 5470, POSTGRES_DB: 'postgres', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'bench', JWT_SECRET: 'benchbenchbenchbenchbenchbenchbench1', PGRST_DB_SCHEMAS: 'api', PGRST_DB_POOL: 16 }), sides = { official: { url: 'http://127.0.0.1:8210', g: cgC(D.rest) }, ours: { ...o, url: o.url + '/rest/v1' } }; out.soak = {}
    for (const k in sides) { const g = sides[k].g, m = [snap(g).anon]; let n = 0, bad = 0, p = 0; for (let i = 0; i < 4; i++) { const w = await wrk(sides[k].url + (i % 2 ? '/big?select=id,name&limit=1000' : '/big?id=eq.500000&select=id,name'), i % 2 ? 64 : 200, 8, []); n += w.n; bad += w.bad; p = Math.max(p, w.p99); m.push(snap(g).anon) } await sleep(5000); m.push(snap(g).anon); out.soak[k] = { m, n, bad }; say(`32 s heavy load ${k.padEnd(8)} memory MB before, after each 8 s, 5 s later: ${m.map(x => f(x)).join(' ')} | ${n} requests, ${bad} errors, worst p99 ${f(p, 1)} ms`) }
    await o.stop()
  }
}
fs.mkdirSync(FILES, { recursive: true })
for (const g of groups.split(',')) { try { await G[g]() } catch (e) { say('FAILED', g, String(e.stack).slice(0, 600)) } }
for (const p of started) try { p.kill() } catch {}
if (rows.length) { const H = ['case', 'side', 'req/s', 'p50 ms', 'p90 ms', 'p99 ms', 'srv us/req', 'db us/req', 'peak MB', 'threads', 'KB/answer', 'errors'], w = H.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length))); for (const r of [H, ...rows]) say(r.map((x, i) => i < 2 ? x.padEnd(w[i]) : x.padStart(w[i])).join('  ')) }
fs.writeFileSync(import.meta.dirname + '/stack-' + groups.replaceAll(',', '-') + '.json', JSON.stringify(out, null, 1)); process.exit(0)
