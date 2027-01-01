// Checks that docs/settings.md lists every environment variable the program reads, and nothing
// that the program does not read. Run: node tests/settings_doc.mjs
import { readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const sources = [
  'config/config.blood', 'config/auth.blood', 'config/env_file.blood',
  'realtime/settings.blood', 'main.blood', 'supervise.blood'
]
const read = p => readFileSync(new URL(p, root), 'utf8')

// Quoted upper-case tokens in the settings files are the names passed to the environment.
const NON_ENV = new Set(['ANONYMOUS_USERS', 'EMAIL', 'KEYCLOAK', 'PHONE', 'GOTRUE_EXTERNAL_'])
const code = new Set()
const hooks = new Set()
const suffixes = new Set()
for (const file of sources) {
  const text = read(file)
  for (const [, name] of text.matchAll(/"([A-Z][A-Z0-9_]{2,})"/g)) {
    if (NON_ENV.has(name) || /^PGRST\d+$/.test(name)) continue
    if (name.startsWith('GOTRUE_HOOK_')) {
      if (name.endsWith('_ENABLED')) hooks.add(name.slice(0, -8))
      else if (name.endsWith('_URI')) hooks.add(name.slice(0, -4))
      else if (name.endsWith('_SECRETS')) code.add(name)
      else hooks.add(name)
    } else if (name.startsWith('_')) suffixes.add(name)
    else code.add(name)
  }
}
for (const base of hooks) {
  code.delete(base)
  code.add(`${base}_ENABLED`)
  code.add(`${base}_URI`)
}
// Provider suffixes are appended to `${prefix}` in auth.blood's providers() function.
const auth = read('config/auth.blood')
const providers = auth.slice(auth.indexOf('priv fn providers()'), auth.indexOf('priv fn hook('))
for (const [, suffix] of providers.matchAll(/\$\{\w+\}(_[A-Z0-9_]+)/g)) {
  suffixes.add(suffix)
}
for (const suffix of suffixes) code.add(`GOTRUE_EXTERNAL_EXAMPLE${suffix}`)

// The first column of every table row in the docs is one name or a name pattern.
const docs = []
for (const [, name] of read('docs/settings.md').matchAll(/^\|\s*`([A-Z][A-Z0-9_<>-]*)`\s*\|/gm)) docs.push(name)

const pattern = doc => new RegExp('^' + doc.replace(/<[^>]+>/g, '[A-Z0-9_]+') + '$')
const undocumented = [...code].filter(n => !docs.some(d => pattern(d).test(n))).sort()
const unread = docs.filter(d => ![...code].some(n => pattern(d).test(n))).sort()

for (const n of undocumented) console.log('in code, missing from docs/settings.md:', n)
for (const d of unread) console.log('in docs/settings.md, never read by code:', d)
console.log(`code ${code.size} names, docs ${docs.length} entries, ${undocumented.length + unread.length} missing`)
process.exit(undocumented.length + unread.length ? 1 : 0)
