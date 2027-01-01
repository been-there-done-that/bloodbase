// Runs every named code block of docs/guides/*.md in page order against a server of its own.
//   node tests/guides.mjs [--build] [--keep]
// Needs the dev PostgreSQL on 127.0.0.1:5455 (sh tools/stack.sh db). It creates and drops the
// database zz_guides. Blocks marked `skip <reason>` in their info string are counted, not run.
// Run JavaScript blocks with @supabase/supabase-js from /tmp/bb-jsref (as tests/js_reference does).
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const guidesDir = path.join(root, 'docs', 'guides')
const port = 8340
const base = `http://127.0.0.1:${port}`
const db = 'zz_guides'
const pgHost = '127.0.0.1'
const pgPort = '5455'
const pgPass = 'spec'
const bin = '/tmp/opencode/bloodbase-guides'
const runDir = '/tmp/opencode/guides-run'
const storageDir = '/tmp/opencode/guides-storage'
const deps = '/tmp/bb-jsref/node_modules'
const build = process.argv.includes('--build')
const keep = process.argv.includes('--keep')

// Placeholder keys in the guides are replaced by these run-time values.
const KEYS = {
  'sb_publishable_...': 'sb_publishable_abcdefghijklmnopqrstuvwx',
  'sb_secret_...': 'sb_secret_abcdefghijklmnopqrstuvwx',
}

const ORDER = [
  'quickstart.md', 'without-docker.md', 'app-javascript.md', 'app-python.md', 'app-flutter.md',
  'tables-and-data.md', 'row-security.md', 'auth.md', 'storage.md', 'realtime.md',
  'functions.md', 'graphql.md', 'rest-api.md', 'dashboard.md', 'ai-tools.md',
  'production.md', 'feature-parity.md',
]

function psql(sql, database, user = 'supabase_admin') {
  return execFileSync('psql', ['-h', pgHost, '-p', pgPort, '-U', user, '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-qAt', '-X'], {
    input: sql.trimEnd() + '\n', encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: pgPass },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function replace(text) {
  let s = text.replaceAll('http://localhost:8000', base)
  for (const [placeholder, real] of Object.entries(KEYS)) s = s.replaceAll(placeholder, real)
  return s
}

function blocks(md) {
  const out = []
  const re = /^```([^\n]*)\n([\s\S]*?)^```/gm
  let m
  while ((m = re.exec(md)) !== null) {
    const info = m[1].trim()
    const named = info.match(/\[([^\]]+)\]/)
    if (!named) continue
    const name = named[1]
    const lang = info.slice(0, named.index).trim().split(/\s+/)[0].toLowerCase()
    const flags = info.slice(named.index + named[0].length).trim()
    out.push({ name, lang, flags, code: m[2], line: md.slice(0, m.index).split('\n').length })
  }
  return out
}

let server = null
let passed = 0
let skipped = 0
let failed = 0

const env = {
  ...process.env,
  BLOODBASE_PORT: String(port),
  BLOODBASE_SETUP: 'true',
  BLOODBASE_SUPERVISE: 'false',
  BLOODBASE_STORAGE_DIR: storageDir,
  BLOODBASE_PUBLISH: `127.0.0.1:${port}`,
  POSTGRES_HOST: pgHost,
  POSTGRES_PORT: pgPort,
  POSTGRES_DB: db,
  POSTGRES_USER: 'postgres',
  POSTGRES_PASSWORD: pgPass,
  JWT_SECRET: 'reallyreallyreallyreallyverysafe',
  SUPABASE_PUBLISHABLE_KEY: KEYS['sb_publishable_...'],
  SUPABASE_SECRET_KEY: KEYS['sb_secret_...'],
  DASHBOARD_USERNAME: 'owner',
  DASHBOARD_PASSWORD: 'correct-horse-battery',
  SITE_URL: 'http://localhost:3000',
  SUPABASE_PUBLIC_URL: 'http://localhost:8000',
  PGRST_DB_MAX_ROWS: '1000',
  ENABLE_ANONYMOUS_USERS: 'true',
  MCP_ENABLED: 'true',
  S3_PROTOCOL_ACCESS_KEY_ID: 'devkey',
  S3_PROTOCOL_ACCESS_KEY_SECRET: 'devsecret',
  RATE_LIMIT_HEADER: 'X-Forwarded-For',
}

function startServer() {
  if (build || !fs.existsSync(bin)) {
    console.log('building the server...')
    execFileSync('blood', ['build', '-o', bin], { cwd: root, stdio: 'inherit' })
  }
  server = spawn(bin, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  server.stdout.on('data', d => { log += d })
  server.stderr.on('data', d => { log += d })
  const deadline = Date.now() + 60_000
  return (async () => {
    while (Date.now() < deadline) {
      if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}:\n${log}`)
      try { if ((await fetch(base + '/health')).ok) return } catch {}
      await new Promise(r => setTimeout(r, 200))
    }
    throw new Error(`server did not become ready:\n${log}`)
  })()
}

function stopServer() {
  if (server && server.exitCode === null) server.kill('SIGTERM')
}

async function runBlock(block, seq, file) {
  const code = replace(block.code)
  const label = `${file} [${block.name}] (line ${block.line})`
  if (block.lang === 'sql') {
    psql(code, db, /\badmin\b/.test(block.flags) ? 'supabase_admin' : 'postgres')
    // DDL announces a schema reload over NOTIFY; give the REST service a moment to see it.
    await new Promise(r => setTimeout(r, 400))
    console.log(`ok   ${label}`)
    passed++
    return
  }
  if (block.lang === 'js' || block.lang === 'mjs') {
    const target = path.join(runDir, `${String(seq).padStart(3, '0')}-${path.basename(block.name)}`)
    fs.writeFileSync(target, code)
    try {
      const out = execFileSync('node', [target], {
        cwd: runDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, BLOODBASE_URL: base },
      })
      console.log(`ok   ${label}${out.trim() ? '  ' + out.trim().split('\n').slice(-1)[0].slice(0, 100) : ''}`)
      passed++
    } catch (e) {
      console.log(`FAIL ${label}\n${(e.stdout ?? '') + (e.stderr ?? '')}`)
      failed++
      throw new Error(`failed: ${label}`)
    }
    return
  }
  if (block.lang === 'sh' || block.lang === 'bash') {
    try {
      const out = execFileSync('bash', ['-c', code.replace(/^bloodbase /gm, `${bin} `)], {
        cwd: runDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, BLOODBASE_PORT: '8341' },
      })
      console.log(`ok   ${label}${out.trim() ? '  ' + out.trim().split('\n').slice(-1)[0].slice(0, 100) : ''}`)
      passed++
    } catch (e) {
      console.log(`FAIL ${label}\n${(e.stdout ?? '') + (e.stderr ?? '')}`)
      failed++
      throw new Error(`failed: ${label}`)
    }
    return
  }
  console.log(`FAIL ${label} (no runner for ${block.lang || 'plain'})`)
  failed++
  throw new Error(`no runner: ${label}`)
}

try {
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.mkdirSync(runDir, { recursive: true })
  if (!fs.existsSync(path.join(runDir, 'node_modules'))) fs.symlinkSync(deps, path.join(runDir, 'node_modules'))
  fs.rmSync(storageDir, { recursive: true, force: true })
  fs.mkdirSync(storageDir, { recursive: true })

  psql(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${db}' and pid <> pg_backend_pid()`, 'postgres')
  psql(`drop database if exists ${db}`, 'postgres')
  psql(`create database ${db} owner postgres`, 'postgres')
  await startServer()
  // The Docker image starts with the auth schema migrated; on a bare database the auth
  // service creates it at its first request. Warm it up so auth.uid() exists in policies.
  const warm = await fetch(base + '/auth/v1/signup', {
    method: 'POST',
    headers: { apikey: KEYS['sb_publishable_...'], 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'warmup@example.com', password: 'correct horse 1' }),
  })
  if (!warm.ok) throw new Error(`auth warm-up failed: ${warm.status} ${await warm.text()}`)
  psql(`delete from auth.users where email = 'warmup@example.com'`, db)
  // Match the grants of the image's postgres database on a bare database.
  psql(`
    grant usage on schema auth, storage to postgres;
    grant all on all tables in schema auth, storage to postgres;
    grant all on all sequences in schema auth, storage to postgres;
    grant all on schema auth to supabase_auth_admin;
    grant all on schema storage to supabase_storage_admin;
  `, db)

  const files = ORDER.filter(f => fs.existsSync(path.join(guidesDir, f)))
  let seq = 0
  for (const file of files) {
    const md = fs.readFileSync(path.join(guidesDir, file), 'utf8')
    const all = blocks(md)
    console.log(`\n== ${file} (${all.length} named blocks)`)
    for (const b of all) {
      const skip = b.flags.match(/^skip\b(?:\s+(.*))?$/)
      if (skip) {
        skipped++
        console.log(`skip ${file} [${b.name}] (line ${b.line})${skip[1] ? '  ' + skip[1] : ''}`)
        continue
      }
      await runBlock(b, seq++, file)
    }
  }
  console.log(`\n${passed} runnable blocks passed, ${skipped} marked not runnable, ${failed} failed`)
} catch (e) {
  console.error(`\n${e.message}`)
  if (!keep) console.error('Stopped here to keep later blocks in page order.')
  process.exitCode = 1
} finally {
  stopServer()
  if (!keep) {
    try {
      psql(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${db}' and pid <> pg_backend_pid()`, 'postgres')
      psql(`drop database if exists ${db}`, 'postgres')
      fs.rmSync(runDir, { recursive: true, force: true })
      fs.rmSync(storageDir, { recursive: true, force: true })
    } catch (e) { console.error(`clean-up: ${e.message}`) }
  }
}
