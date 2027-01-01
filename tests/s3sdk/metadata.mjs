// S3 user metadata: x-amz-meta-* on PUT/GET/HEAD, 2 KB cap, COPY/REPLACE, multipart initiate.
//   node tests/storage_metadata.mjs [port]
import { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, DeleteObjectCommand, DeleteBucketCommand } from '@aws-sdk/client-s3'

const PORT = Number(process.argv[2] ?? 8145)
const c = new S3Client({ endpoint: `http://127.0.0.1:${PORT}/storage/v1/s3`, region: 'local', forcePathStyle: true, credentials: { accessKeyId: 'devkey', secretAccessKey: 'devsecret' } })
const B = `meta-${Date.now().toString(36)}`
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 260))) }

await c.send(new CreateBucketCommand({ Bucket: B }))
const meta = { who: 'me', 'two-words': 'hello world', ascii: 'ABC-123' }
await c.send(new PutObjectCommand({ Bucket: B, Key: 'm.txt', Body: 'hello', Metadata: meta, ContentType: 'text/plain' }))
for (const [name, cmd] of [['GET', new GetObjectCommand({ Bucket: B, Key: 'm.txt' })], ['HEAD', new HeadObjectCommand({ Bucket: B, Key: 'm.txt' })]]) {
  const r = await c.send(cmd)
  check(`${name} keeps all metadata`, Object.entries(meta).every(([k, v]) => r.Metadata?.[k.toLowerCase()] === v), JSON.stringify(r.Metadata))
}

// 2 KB limit: key ("big") + value bytes <= 2048.
await c.send(new PutObjectCommand({ Bucket: B, Key: 'ok2048.txt', Body: 'x', Metadata: { big: 'a'.repeat(2045) } }))
check('metadata at 2048 bytes accepted', (await c.send(new HeadObjectCommand({ Bucket: B, Key: 'ok2048.txt' }))).Metadata?.big.length === 2045)
try {
  await c.send(new PutObjectCommand({ Bucket: B, Key: 'over2048.txt', Body: 'x', Metadata: { big: 'a'.repeat(2046) } }))
  check('metadata over 2 KB refused', false, 'accepted')
} catch (e) {
  check('metadata over 2 KB refused', e.$metadata?.httpStatusCode === 400, `${e.name} ${e.message}`)
}
try { await c.send(new HeadObjectCommand({ Bucket: B, Key: 'over2048.txt' })); check('nothing stored over limit', false) }
catch (e) { check('nothing stored over limit', e.$metadata?.httpStatusCode === 404, e.name) }

// COPY keeps source metadata; REPLACE uses destination request metadata.
await c.send(new CopyObjectCommand({ Bucket: B, Key: 'copied.txt', CopySource: `${B}/m.txt` }))
let head = await c.send(new HeadObjectCommand({ Bucket: B, Key: 'copied.txt' }))
check('copy COPY keeps metadata', Object.entries(meta).every(([k, v]) => head.Metadata?.[k.toLowerCase()] === v), JSON.stringify(head.Metadata))
check('copy COPY keeps content type', head.ContentType === 'text/plain', head.ContentType)

await c.send(new CopyObjectCommand({ Bucket: B, Key: 'replaced.txt', CopySource: `${B}/m.txt`, MetadataDirective: 'REPLACE', Metadata: { fresh: 'yes' }, ContentType: 'application/octet-stream' }))
head = await c.send(new HeadObjectCommand({ Bucket: B, Key: 'replaced.txt' }))
check('copy REPLACE replaces metadata', JSON.stringify(head.Metadata) === '{"fresh":"yes"}', JSON.stringify(head.Metadata))
check('copy REPLACE replaces content type', head.ContentType === 'application/octet-stream', head.ContentType)

try {
  await c.send(new CopyObjectCommand({ Bucket: B, Key: 'bad.txt', CopySource: `${B}/m.txt`, MetadataDirective: 'INVALID' }))
  check('invalid metadata directive refused', false)
} catch (e) { check('invalid metadata directive refused', e.$metadata?.httpStatusCode === 400, e.name) }

// Multipart initiated with metadata.
const init = await c.send(new CreateMultipartUploadCommand({ Bucket: B, Key: 'mp.txt', Metadata: { part: 'one' }, ContentType: 'text/plain' }))
const p1 = await c.send(new UploadPartCommand({ Bucket: B, Key: 'mp.txt', UploadId: init.UploadId, PartNumber: 1, Body: 'multipart' }))
await c.send(new CompleteMultipartUploadCommand({ Bucket: B, Key: 'mp.txt', UploadId: init.UploadId, MultipartUpload: { Parts: [{ ETag: p1.ETag, PartNumber: 1 }] } }))
head = await c.send(new HeadObjectCommand({ Bucket: B, Key: 'mp.txt' }))
check('multipart keeps metadata', head.Metadata?.part === 'one' && head.ContentType === 'text/plain', JSON.stringify(head.Metadata) + ' ' + head.ContentType)

for (const key of ['m.txt', 'ok2048.txt', 'copied.txt', 'replaced.txt', 'mp.txt']) {
  await c.send(new DeleteObjectCommand({ Bucket: B, Key: key }))
}
await c.send(new DeleteBucketCommand({ Bucket: B }))
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
