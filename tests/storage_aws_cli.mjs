// Official AWS CLI 1.x against our S3 endpoint: sync 50 files, list, copy, download, incremental.
//   node tests/storage_aws_cli.mjs [port]
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs'

const PORT = Number(process.argv[2] ?? 8145)
const EP = `http://127.0.0.1:${PORT}/storage/v1/s3`
const B = `cli-${Date.now().toString(36)}`
const SRC = '/tmp/opencode/aws-cli-src'
const DST = '/tmp/opencode/aws-cli-dst'
const env = { ...process.env, AWS_ACCESS_KEY_ID: 'devkey', AWS_SECRET_ACCESS_KEY: 'devsecret', AWS_DEFAULT_REGION: 'local' }
const aws = (...args) => execFileSync('aws', [`--endpoint-url=${EP}`, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 260))) }

rmSync(SRC, { recursive: true, force: true })
rmSync(DST, { recursive: true, force: true })
mkdirSync(SRC, { recursive: true })
mkdirSync(DST, { recursive: true })
for (let i = 1; i <= 50; i++) writeFileSync(`${SRC}/f-${String(i).padStart(2, '0')}.txt`, `file ${i} payload\n`)
writeFileSync(`${SRC}/é ü.txt`, 'unicode name\n')

try {
  aws('s3api', 'create-bucket', '--bucket', B, '--create-bucket-configuration', 'LocationConstraint=local')
  const up = aws('s3', 'sync', SRC, `s3://${B}`, '--no-progress')
  check('aws sync uploads 51 files', up.trim().split('\n').filter(l => l.startsWith('upload:')).length === 51, up.slice(-200))
  const listed = aws('s3', 'ls', `s3://${B}/`)
  check('aws s3 ls lists 51 objects', listed.trim().split('\n').length === 51)
  aws('s3', 'cp', `s3://${B}/f-01.txt`, `s3://${B}/copied.txt`)
  const down = aws('s3', 'sync', `s3://${B}/`, DST, '--no-progress', '--exclude', 'copied.txt')
  check('aws sync downloads 51 files', down.trim().split('\n').filter(l => l.startsWith('download:')).length === 51, down.slice(-200))
  const names = readdirSync(DST).sort()
  const orig = readdirSync(SRC).sort()
  check('sync is byte-exact', JSON.stringify(names) === JSON.stringify(orig) && names.every(n => readFileSync(`${DST}/${n}`).equals(readFileSync(`${SRC}/${n}`))))
  const incUp = aws('s3', 'sync', SRC, `s3://${B}`, '--no-progress')
  const incDown = aws('s3', 'sync', `s3://${B}/`, DST, '--no-progress', '--exclude', 'copied.txt')
  check('incremental sync transfers nothing', !incUp.includes('upload:') && !incDown.includes('download:'), incUp + incDown)
  aws('s3api', 'copy-object', '--bucket', B, '--key', 'replaced.txt', '--copy-source', `${B}/f-01.txt`,
    '--metadata-directive', 'REPLACE', '--metadata', 'note=replaced')
  const meta = JSON.parse(aws('s3api', 'head-object', '--bucket', B, '--key', 'replaced.txt'))
  check('copy-object REPLACE metadata', meta.Metadata?.note === 'replaced', JSON.stringify(meta.Metadata))
} catch (e) {
  check('aws cli run', false, `${e.message} ${e.stderr?.toString().slice(0, 300)}`)
} finally {
  try { aws('s3', 'rb', `s3://${B}`, '--force') } catch { }
  rmSync(SRC, { recursive: true, force: true })
  rmSync(DST, { recursive: true, force: true })
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
