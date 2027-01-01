// Hostile table, column, enum and function names in the four /pg type generators.
// Usage: BIN=/tmp/bloodbase-8196 node tests/generators_hostile.mjs
// Starts its own server on PORT (8196) with database POSTGRES_DB (meta_b).
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const BIN = process.env.BIN || process.env.AUTH_BIN || '/tmp/bloodbase-8196'
const PORT = Number(process.env.AUTH_PORT || 8196)
const DB = process.env.POSTGRES_DB || 'meta_b'
const SECRET = 'reallyreallyreallyreallyverysafe'
const BASE = `http://127.0.0.1:${PORT}`
const pgHost = process.env.POSTGRES_HOST || '127.0.0.1'
const pgPort = process.env.POSTGRES_PORT || '5455'
const pgPassword = process.env.POSTGRES_PASSWORD || 'spec'
const pgEnv = { ...process.env, PGPASSWORD: pgPassword }
const sleep = ms => new Promise(r => setTimeout(r, ms))

let passed = 0, failed = 0
function check(name, cond, detail = '') {
  if (cond) passed++
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 320) : ''}`) }
}
function psql(db, sql) {
  return execFileSync('psql', ['-h', pgHost, '-p', pgPort, '-U', 'supabase_admin', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql], { env: pgEnv, encoding: 'utf8', maxBuffer: 64 << 20 })
}
function serviceKey() {
  const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url')
  const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: 4102444800 })}`
  return `${input}.${crypto.createHmac('sha256', SECRET).update(input).digest('base64url')}`
}
const KEY = serviceKey()
const H = ['h', '\nPWN_CODE\n', '"', '`', ';', '\\', '"""'].join('')
const qi = s => '"' + s.replaceAll('"', '""') + '"'
const ql = s => "'" + s.replaceAll("'", "''") + "'"
const SCHEMA = 'zz_hostile_gen'
const labels = [`v_${H}`, 'nl\nx', 'q"y', 'b`z', 's;w', 'bs\\v', 't"""u']
const cols = [`c_${H}`, 'plain_id', 'nl\nx', 'q"y', 'b`z', 's;w', 'bs\\v', 't"""u']
const setup = `drop schema if exists ${SCHEMA} cascade;
create schema ${SCHEMA};
create type ${SCHEMA}.${qi('e_' + H)} as enum (${labels.map(ql).join(', ')});
create table ${SCHEMA}.${qi('t_' + H)} (${cols.map((c, i) => `${qi(c)} ${i === 1 ? 'integer primary key' : 'text'}`).join(', ')});
create function ${SCHEMA}.${qi('f_' + H)}(${qi('a_' + H)} text) returns text language sql stable as $$ select $1 $$;`

let server = null, serverErr = ''
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  POSTGRES_HOST: pgHost, POSTGRES_PORT: pgPort, POSTGRES_DB: DB, POSTGRES_PASSWORD: pgPassword,
  JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '2',
  BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
  SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: BASE,
}
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return true } catch {}
    await sleep(100)
  }
  return false
}
async function generate(kind) {
  const r = await fetch(`${BASE}/pg/generators/${kind}?included_schemas=${SCHEMA}`, { headers: { apikey: KEY, authorization: `Bearer ${KEY}` } })
  const text = await r.text()
  return { status: r.status, text }
}
const tsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-hostile-gen-'))
try {
  psql(DB, setup)
  server = spawn(BIN, [], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  server.stderr.on('data', d => { serverErr += d })
  if (!await waitHealth()) throw new Error(`server did not start: ${serverErr.slice(0, 400)}`)
  const outputs = {}
  for (const kind of ['typescript', 'python', 'go', 'swift']) {
    outputs[kind] = await generate(kind)
    check(`${kind} generator answers 200`, outputs[kind].status === 200 && outputs[kind].text.length > 50, `${outputs[kind].status} ${outputs[kind].text.slice(0, 160)}`)
    check(`${kind} has no raw injected line`, !outputs[kind].text.includes('\nPWN_CODE'))
  }
  // Python parses with ast
  const pyFile = path.join(tsDir, 'database_types.py')
  fs.writeFileSync(pyFile, outputs.python.text)
  let pyOk = true, pyErr = ''
  try {
    execFileSync('python3', ['-I', '-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: outputs.python.text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) { pyOk = false; pyErr = `${e.stderr || ''}${e.stdout || ''}`.slice(0, 500) }
  check('python generator output parses with ast', pyOk, pyErr)

  // TypeScript compiles with tsc
  const tsFile = path.join(tsDir, 'database.types.ts')
  fs.writeFileSync(tsFile, outputs.typescript.text)
  let tsOk = true, tsErr = ''
  const tsc = '/tmp/bb-jsref/node_modules/.bin/tsc'
  if (fs.existsSync(tsc)) {
    try {
      execFileSync(tsc, ['--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', tsFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) { tsOk = false; tsErr = `${e.stdout || ''}${e.stderr || ''}`.slice(0, 500) }
  } else {
    tsOk = false; tsErr = 'tsc not found'
  }
  check('typescript generator output compiles with tsc', tsOk, tsErr)

  // Go parses with gofmt when installed
  let goOk = true, goErr = ''
  try {
    execFileSync('gofmt', ['-e'], { input: outputs.go.text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    if (e.code === 'ENOENT') {
      goOk = !outputs.go.text.includes('\nPWN_CODE') && outputs.go.text.includes('package database')
    } else { goOk = false; goErr = `${e.stderr || ''}${e.stdout || ''}`.slice(0, 500) }
  }
  check('go generator output parses with gofmt', goOk, goErr)

  // Swift has no compiler here: check the syntax hazards in text
  const swift = outputs.swift.text
  check('swift generator output has no raw triple quotes', !swift.includes('"""'))
  check('swift generator output uses no single-quoted strings', !swift.includes("'"))
  check('swift generator output has sanitized enum cases', /\bcase\s+[A-Za-z_][A-Za-z0-9_]*\s*=/.test(swift) && !swift.includes('\nPWN_CODE'))
  check('swift generator output keeps balanced braces', (swift.match(/\{/g) || []).length === (swift.match(/\}/g) || []).length)
} finally {
  try { psql(DB, `drop schema if exists ${SCHEMA} cascade;`) } catch {}
  if (server && server.exitCode === null) {
    server.kill('SIGTERM')
    await Promise.race([new Promise(r => server.once('exit', r)), sleep(3000)])
    if (server.exitCode === null) server.kill('SIGKILL')
  }
  try { fs.rmSync(tsDir, { recursive: true, force: true }) } catch {}
}
console.log(`${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
