// Parallel S3 multipart uploads: 8 parts in parallel, 20 rounds.
//   node tests/storage_mp_parallel.mjs [port]
import { S3Client, CreateBucketCommand, GetObjectCommand, DeleteObjectCommand, DeleteBucketCommand } from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import crypto from 'node:crypto'

const PORT = Number(process.argv[2] ?? 8145)
const c = new S3Client({ endpoint: `http://127.0.0.1:${PORT}/storage/v1/s3`, region: 'local', forcePathStyle: true, credentials: { accessKeyId: 'devkey', secretAccessKey: 'devsecret' } })
const B = `mp-par-${Date.now().toString(36)}`
await c.send(new CreateBucketCommand({ Bucket: B }))
let bad = 0
for (let round = 0; round < 20; round++) {
  const data = crypto.randomBytes(40 * 1024 * 1024)
  const key = `big-${round}`
  try {
    await new Upload({ client: c, queueSize: 8, partSize: 5 * 1024 * 1024, params: { Bucket: B, Key: key, Body: data } }).done()
    const got = Buffer.from(await (await c.send(new GetObjectCommand({ Bucket: B, Key: key }))).Body.transformToByteArray())
    if (!got.equals(data)) throw new Error('content mismatch')
    await c.send(new DeleteObjectCommand({ Bucket: B, Key: key }))
  } catch (e) {
    bad++
    console.log('FAIL round', round, e.name, e.message?.slice(0, 160))
  }
}
await c.send(new DeleteBucketCommand({ Bucket: B }))
console.log(bad ? `${bad}/20 failed` : '20/20 ok')
process.exit(bad ? 1 : 0)
