# Storage

Store files in buckets and serve them through the Supabase Storage API. Bytes live in a local folder (`BLOODBASE_STORAGE_DIR`) or in an S3 bucket you configure; the metadata and policies live in PostgreSQL.

## Public bucket

A public bucket serves files without a token. Create it and upload with the secret key, then read the public address with no key at all:

```js [buckets.mjs]
import { createClient } from '@supabase/supabase-js'

const url = 'http://localhost:8000'
const admin = createClient(url, 'sb_secret_...')
const { error: e1 } = await admin.storage.createBucket('guide-public', { public: true })
if (e1) throw e1

const { error: e2 } = await admin.storage.from('guide-public')
  .upload('hello.txt', new Blob(['public file']), { contentType: 'text/plain' })
if (e2) throw e2

const publicUrl = createClient(url, 'sb_publishable_...')
  .storage.from('guide-public').getPublicUrl('hello.txt').data.publicUrl
console.log('public file:', await (await fetch(publicUrl)).text())
```

Uploads still check `storage.objects` policies unless you use the secret key; a public bucket only means downloads skip those checks.

Files can be copied, moved, listed, deleted and read in byte ranges. Buckets can set `fileSizeLimit` and `allowedMimeTypes` (default file size limit: 50 MiB, `FILE_SIZE_LIMIT`).

## Private bucket and policies

Private buckets check `storage.objects` policies for every request, using the same row security as ordinary tables:

```sql [policy.sql]
create policy "owners read their private files"
  on storage.objects for select to authenticated
  using (bucket_id = 'guide-private' and owner_id = auth.uid()::text);

create policy "owners upload their private files"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'guide-private' and owner_id = auth.uid()::text);
```

```js [private.mjs]
import { createClient } from '@supabase/supabase-js'

const url = 'http://localhost:8000'
const admin = createClient(url, 'sb_secret_...')
await admin.storage.createBucket('guide-private', { public: false })

const ann = createClient(url, 'sb_publishable_...')
const { error: e1 } = await ann.auth.signInWithPassword({ email: 'rls-ann@example.com', password: 'correct horse 1' })
if (e1) throw e1

const { error: e2 } = await ann.storage.from('guide-private')
  .upload('notes/secret.txt', new Blob(['private file']), { contentType: 'text/plain' })
if (e2) throw e2

const { data: file, error: e3 } = await ann.storage.from('guide-private').download('notes/secret.txt')
if (e3) throw e3
console.log('private file:', await file.text())

const { data: link, error: e4 } = await ann.storage.from('guide-private').createSignedUrl('notes/secret.txt', 60)
if (e4) throw e4
const viaLink = await (await fetch(link.signedUrl)).text()
console.log('signed link:', viaLink)
```

`createSignedUrl` gives a temporary address for one file; the caller needs the select policy when creating the link, and anyone holding the link can fetch it until it expires. Signed upload links work the other way: `createSignedUploadUrl` gives a token for a PUT that a client may make without being signed in.

## Large files and resumable upload

For large or unreliable connections, create a signed upload URL and use TUS-style upload with that token. Upload state is bound to the creator and checked again when the upload completes.

```js [resumable.mjs]
import { createClient } from '@supabase/supabase-js'

const client = createClient('http://localhost:8000', 'sb_publishable_...')
await client.auth.signInWithPassword({ email: 'rls-ann@example.com', password: 'correct horse 1' })

const { data: signed, error: e1 } = await client.storage.from('guide-private')
  .createSignedUploadUrl('notes/uploaded.txt')
if (e1) throw e1
const body = new Blob(['uploaded in one piece with a signed upload token'], { contentType: 'text/plain' })
const { error: e2 } = await client.storage.from('guide-private')
  .uploadToSignedUrl('notes/uploaded.txt', signed.token, body)
if (e2) throw e2
console.log('signed upload:', signed.path)
```

Raw uploads over 1 MiB are spooled to disk as they arrive, so the server's memory does not grow with the file. Open upload counts and bytes are limited by `BLOODBASE_MAX_OPEN_UPLOADS` and `BLOODBASE_MAX_OPEN_UPLOAD_BYTES`; a slow client is closed after 30 seconds without bytes.

## Image sizes

Resizing needs a separate [imgproxy](https://imgproxy.net/) server. Set `IMGPROXY_URL`, `IMGPROXY_KEY`, `IMGPROXY_SALT` and `IMGPROXY_SOURCE_HOST`; `IMGPROXY_ALLOW_UNSIGNED=true` is only for local development.

```sh [imgproxy.sh] skip needs an imgproxy container and its settings
IMGPROXY_URL=http://127.0.0.1:5001
IMGPROXY_KEY=your-hex-key
IMGPROXY_SALT=your-hex-salt
IMGPROXY_SOURCE_HOST=127.0.0.1:8000
```

```js [transform.mjs] skip needs IMGPROXY_URL for the rendered image
import { createClient } from '@supabase/supabase-js'
const client = createClient('http://localhost:8000', 'sb_publishable_...')
const { data } = client.storage.from('guide-public').getPublicUrl('photo.jpg', {
  transform: { width: 300, height: 200, format: 'webp' },
})
const image = await fetch(data.publicUrl)
console.log(image.status)
```

## S3 protocol

Tools that speak S3 can use `/storage/v1/s3` with SigV4 keys set in `S3_PROTOCOL_ACCESS_KEY_ID` and `S3_PROTOCOL_ACCESS_KEY_SECRET`. Here is a minimal signed PUT and GET using Node's `crypto`:

```js [s3.mjs]
import { createHash, createHmac } from 'node:crypto'

const key = process.env.S3_PROTOCOL_ACCESS_KEY_ID ?? 'YOUR_S3_ACCESS_KEY'
const secret = process.env.S3_PROTOCOL_ACCESS_KEY_SECRET ?? 'YOUR_S3_SECRET_KEY'
const region = 'local'
const sha = b => createHash('sha256').update(b).digest('hex')
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()

async function s3(method, path, body = Buffer.alloc(0)) {
  const u = new URL('http://localhost:8000' + path)
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const day = date.slice(0, 8)
  const hash = sha(body)
  const headers = { host: u.host, 'x-amz-content-sha256': hash, 'x-amz-date': date }
  const names = Object.keys(headers).sort()
  const canonical = `${method}\n${u.pathname.split('/').map(enc).join('/')}\n\n`
    + names.map(n => `${n}:${headers[n]}\n`).join('') + `\n${names.join(';')}\n${hash}`
  const scope = `${day}/${region}/s3/aws4_request`
  const text = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha(canonical)}`
  let k = hmac('AWS4' + secret, day)
  for (const part of [region, 's3', 'aws4_request']) k = hmac(k, part)
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', k).update(text).digest('hex')}`
  const r = await fetch(u, { method, headers, body: method === 'GET' ? undefined : body })
  return { status: r.status, text: await r.text() }
}

console.log('put:', (await s3('PUT', '/storage/v1/s3/guide-public/from-s3.txt', Buffer.from('via S3'))).status)
console.log('get:', (await s3('GET', '/storage/v1/s3/guide-public/from-s3.txt')).text)
```

## An S3 bucket behind Storage

To keep file bytes in AWS S3, Cloudflare R2 or another S3 service instead of a local folder, set:

```sh [backend.sh] skip needs your S3 bucket credentials
STORAGE_BACKEND=s3
GLOBAL_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com
GLOBAL_S3_BUCKET=my-files
REGION=eu-central-1
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
```

Bloodbase then puts and gets every object in that bucket under `TENANT_ID` (default `stub`), and the services do not care which backend holds the bytes.

## Different from Supabase

- Image resizing needs a separate imgproxy server (`IMGPROXY_URL`); without it, transform URLs do not render.
- Object lifecycles (`/bucket/{id}/lifecycle`) and CDN cache purge (`/cdn/...`) are missing.
- Signed upload links last `UPLOAD_SIGNED_URL_EXPIRATION_TIME` seconds (7200 by default; the bare official dev container uses 60).
- Several deliberate safety differences: hostile percent-encoded paths are refused early as plain text, a 1025-byte object name answers 400 instead of a filesystem error, copy and move check the destination bucket's size limit and MIME types, and slow large uploads are bounded and spooled.
- Open uploads are bounded by `BLOODBASE_MAX_OPEN_UPLOADS` (100) and `BLOODBASE_MAX_OPEN_UPLOAD_BYTES` (1 GiB); `RATE_LIMIT_HEADER` must name a header set by your proxy for per-address anonymous limits.
- Downloads above 1 MiB stream in pieces, so memory does not grow with the file.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front.
- Nothing else known for the ordinary Storage API.

## More

- Supabase's docs: [Storage overview](https://supabase.com/docs/guides/storage), [Creating buckets](https://supabase.com/docs/guides/storage/buckets/creating-buckets), [Access control](https://supabase.com/docs/guides/storage/security/access-control), [Signed URLs](https://supabase.com/docs/guides/storage/serving/downloads), [Resumable uploads](https://supabase.com/docs/guides/storage/uploads/resumable-uploads), [Image transformations](https://supabase.com/docs/guides/storage/serving/image-transformations), [S3 compatibility](https://supabase.com/docs/guides/storage/s3/compatibility).
- Our reference: [Settings](/settings), [Row security](/guides/row-security), [Production](/guides/production), [Compatibility in detail](/compat).
