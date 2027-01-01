// Storage reference checks: buckets, objects, signed URLs, listing and lifecycle.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
function method(m, fn, extra = {}) { return { method: m, kind: 'method', name: `${m} method`, ...extra, run: fn } }
function ex(m, name, fn, extra = {}) { return { method: m, kind: 'example', name, ...extra, run: fn } }
const LIFE = { nc: 'object lifecycles are disabled in the local official storage server' }
const PURGE = { nc: 'CDN purge endpoint is not configured in the local official storage server' }
function bname(ctx, suffix = '') { return ('zz-jsref-' + ctx.tag.replace(/_/g, '-') + (suffix ? '-' + suffix : '')).slice(0, 60) }
function svc({ mk }) { return mk('service') }
async function bucket(ctx, suffix = '', opts = {}) {
  const c = svc(ctx)
  const b = bname(ctx, suffix)
  const r = await c.storage.createBucket(b, opts)
  return { c, b, create: r, from: c.storage.from(b) }
}
async function withFile(ctx, path = 'folder/avatar1.png', body = PNG, opts = {}, suffix = '', bopts = {}) {
  const x = await bucket(ctx, suffix, bopts)
  const up = await x.from.upload(path, new Blob([body], { type: opts.contentType || 'image/png' }), opts)
  return { ...x, up }
}
async function textOf(r) {
  if (!r || !r.data) return r
  return { ...r, data: typeof r.data.text === 'function' ? await r.data.text() : r.data }
}
async function ownBuckets(r, ctx) {
  if (!r?.data || !Array.isArray(r.data)) return r
  const prefix = bname(ctx).split('-').slice(0, 5).join('-')
  return { ...r, data: r.data.filter(b => String(b.name).startsWith('zz-jsref-' + ctx.tag.split('_')[0] + '-') || String(b.name).startsWith(prefix)).sort((a, b) => String(a.name).localeCompare(String(b.name))) }
}

export const checks = [
  method('copy', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.copy('folder/avatar1.png', 'folder/copy.png')
  }),
  method('createBucket', async (ctx) => svc(ctx).storage.createBucket(bname(ctx), { public: false })),
  method('createSignedUploadUrl', async (ctx) => {
    const x = await bucket(ctx)
    return x.from.createSignedUploadUrl('folder/upload.png')
  }),
  method('createSignedUrl', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.createSignedUrl('folder/avatar1.png', 60)
  }),
  method('createSignedUrls', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.createSignedUrls(['folder/avatar1.png'], 60)
  }),
  method('deleteBucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.deleteBucket(x.b)
  }),
  method('deleteBucketLifecycle', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.deleteBucketLifecycle(x.b)
  }, LIFE),
  method('download', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png', 'download body', { contentType: 'text/plain' })
    return textOf(await x.from.download('folder/avatar1.png'))
  }),
  method('emptyBucket', async (ctx) => {
    const x = await withFile(ctx)
    return x.c.storage.emptyBucket(x.b)
  }),
  method('exists', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.exists('folder/avatar1.png')
  }),
  method('from', async (ctx) => {
    const x = await bucket(ctx)
    return x.from.list()
  }),
  method('getBucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.getBucket(x.b)
  }),
  method('getBucketLifecycle', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.getBucketLifecycle(x.b)
  }, LIFE),
  method('getPublicUrl', async (ctx) => {
    const c = svc(ctx)
    return { data: c.storage.from('zz-jsref-public').getPublicUrl('folder/avatar1.png').data, error: null }
  }),
  method('info', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.info('folder/avatar1.png')
  }),
  method('list', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png')
    await x.from.upload('folder/avatar2.png', new Blob([PNG], { type: 'image/png' }))
    return x.from.list('folder', { limit: 100, offset: 0, sortBy: { column: 'name', order: 'asc' } })
  }),
  method('listBuckets', async (ctx) => {
    await bucket(ctx)
    return ownBuckets(await svc(ctx).storage.listBuckets(), ctx)
  }),
  method('listV2', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png')
    return x.from.listV2({ prefix: 'folder/', limit: 100 })
  }),
  method('move', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.move('folder/avatar1.png', 'folder/moved.png')
  }),
  method('purgeBucketCache', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.purgeBucketCache(x.b)
  }, PURGE),
  method('purgeCache', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.purgeCache('folder/avatar1.png')
  }, PURGE),
  method('remove', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.remove(['folder/avatar1.png'])
  }),
  method('update', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png', 'old', { contentType: 'text/plain' })
    return x.from.update('folder/avatar1.png', new Blob(['new body'], { type: 'text/plain' }), { cacheControl: '3600' })
  }),
  method('updateBucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.updateBucket(x.b, { public: true })
  }),
  method('updateBucketLifecycle', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.updateBucketLifecycle(x.b, { rules: [] })
  }, LIFE),
  method('upload', async (ctx) => {
    const x = await bucket(ctx)
    return x.from.upload('folder/avatar1.png', new Blob(['upload'], { type: 'text/plain' }), { cacheControl: '3600', upsert: false })
  }),
  method('uploadToSignedUrl', async (ctx) => {
    const x = await bucket(ctx)
    const s = await x.from.createSignedUploadUrl('folder/cat.jpg')
    return x.from.uploadToSignedUrl('folder/cat.jpg', s.data.token, new Blob(['cat'], { type: 'image/jpeg' }))
  }),

  ex('copy', 'Copy file', async (ctx) => {
    const x = await withFile(ctx, 'public/avatar1.png')
    return x.from.copy('public/avatar1.png', 'private/avatar2.png')
  }),
  ex('copy', 'Copy file with content encoding', async (ctx) => {
    const x = await withFile(ctx, 'source.txt.gz', 'gzip-ish', { contentType: 'application/gzip' })
    return x.from.copy('source.txt.gz', 'copy.txt.gz', { copyMetadata: false, metadata: { contentEncoding: 'gzip' } })
  }),
  ex('createBucket', 'Create bucket', async (ctx) =>
    svc(ctx).storage.createBucket(bname(ctx), { public: false, allowedMimeTypes: ['image/png'], fileSizeLimit: 1024 })),
  ex('createSignedUploadUrl', 'Create Signed Upload URL', async (ctx) => {
    const x = await bucket(ctx)
    return x.from.createSignedUploadUrl('folder/cat.jpg')
  }),
  ex('createSignedUrl', 'Create Signed URL', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.createSignedUrl('folder/avatar1.png', 60)
  }),
  ex('createSignedUrl', 'Create a signed URL for an asset with transformations', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.createSignedUrl('folder/avatar1.png', 60, { transform: { width: 100, height: 100 } })
  }),
  ex('createSignedUrl', 'Create a signed URL which triggers the download of the asset', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.createSignedUrl('folder/avatar1.png', 60, { download: true })
  }),
  ex('createSignedUrls', 'Create Signed URLs', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png')
    await x.from.upload('folder/avatar2.png', new Blob([PNG], { type: 'image/png' }))
    return x.from.createSignedUrls(['folder/avatar1.png', 'folder/avatar2.png'], 60)
  }),
  ex('deleteBucket', 'Delete bucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.deleteBucket(x.b)
  }),
  ex('deleteBucketLifecycle', 'Delete lifecycle configuration', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.deleteBucketLifecycle(x.b)
  }, LIFE),
  ex('download', 'Download file', async (ctx) => {
    const x = await withFile(ctx)
    return textOf(await x.from.download('folder/avatar1.png'))
  }),
  ex('download', 'Download file with transformations', async (ctx) => {
    const x = await withFile(ctx)
    return textOf(await x.from.download('folder/avatar1.png', { transform: { width: 1, height: 1, quality: 80 } }))
  }),
  ex('download', 'Download with cache control (useful in Edge Functions)', async (ctx) => {
    const x = await withFile(ctx)
    return textOf(await x.from.download('folder/avatar1.png', {}, { cache: 'no-store' }))
  }),
  ex('download', 'Download with abort signal', async (ctx) => {
    const x = await withFile(ctx)
    return textOf(await x.from.download('folder/avatar1.png', {}, { signal: AbortSignal.timeout(5000) }))
  }),
  ex('emptyBucket', 'Empty bucket', async (ctx) => {
    const x = await withFile(ctx)
    return x.c.storage.emptyBucket(x.b)
  }),
  ex('exists', 'Check file existence', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.exists('folder/avatar1.png')
  }),
  ex('from', 'Accessing a bucket', async (ctx) => {
    const x = await bucket(ctx)
    const avatars = x.c.storage.from(x.b)
    return { bucket: avatars.bucketId ?? null, list: await avatars.list() }
  }),
  ex('getBucket', 'Get bucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.getBucket(x.b)
  }),
  ex('getBucketLifecycle', 'Get lifecycle configuration', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.getBucketLifecycle(x.b)
  }, LIFE),
  ex('getPublicUrl', 'Returns the URL for an asset in a public bucket', async (ctx) =>
    ({ data: svc(ctx).storage.from('zz-jsref-public-bucket').getPublicUrl('folder/avatar1.png').data, error: null })),
  ex('getPublicUrl', 'Returns the URL for an asset in a public bucket with transformations', async (ctx) =>
    ({ data: svc(ctx).storage.from('zz-jsref-public-bucket').getPublicUrl('folder/avatar1.png', { transform: { width: 100, height: 100 } }).data, error: null })),
  ex('getPublicUrl', 'Returns the URL which triggers the download of an asset in a public bucket', async (ctx) =>
    ({ data: svc(ctx).storage.from('zz-jsref-public-bucket').getPublicUrl('folder/avatar1.png', { download: true }).data, error: null })),
  ex('info', 'Get file info', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.info('folder/avatar1.png')
  }),
  ex('list', 'List files in a bucket', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png')
    await x.from.upload('folder/avatar2.png', new Blob([PNG], { type: 'image/png' }))
    return x.from.list('folder', { limit: 100, offset: 0, sortBy: { column: 'name', order: 'asc' } })
  }),
  ex('list', 'Search files in a bucket', async (ctx) => {
    const x = await withFile(ctx, 'folder/jon.png')
    await x.from.upload('folder/avatar2.png', new Blob([PNG], { type: 'image/png' }))
    return x.from.list('folder', { limit: 100, offset: 0, sortBy: { column: 'name', order: 'asc' }, search: 'jon' })
  }),
  ex('listBuckets', 'List buckets', async (ctx) => {
    await bucket(ctx)
    return ownBuckets(await svc(ctx).storage.listBuckets(), ctx)
  }),
  ex('listBuckets', 'List buckets with options', async (ctx) => {
    const x = await bucket(ctx)
    const r = await svc(ctx).storage.listBuckets({ limit: 10, offset: 0, sortColumn: 'created_at', sortOrder: 'desc', search: x.b.slice(0, 12) })
    return ownBuckets(r, ctx)
  }),
  ex('listV2', 'List files with pagination', async (ctx) => {
    const x = await withFile(ctx, 'folder/avatar1.png')
    const first = await x.from.listV2({ prefix: 'folder/', limit: 100 })
    let next = null
    if (first.data?.hasNext) next = await x.from.listV2({ prefix: 'folder/', cursor: first.data.nextCursor })
    return { first, next }
  }),
  ex('move', 'Move file', async (ctx) => {
    const x = await withFile(ctx, 'public/avatar1.png')
    return x.from.move('public/avatar1.png', 'private/avatar2.png')
  }),
  ex('purgeBucketCache', 'Purge cache for an entire bucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.purgeBucketCache(x.b)
  }, PURGE),
  ex('purgeBucketCache', 'Purge only transformations for an entire bucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.purgeBucketCache(x.b, { transformations: true })
  }, PURGE),
  ex('purgeCache', 'Purge a single cached object', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.purgeCache('folder/avatar1.png')
  }, PURGE),
  ex('purgeCache', 'Purge only transformations for a single object', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.purgeCache('folder/avatar1.png', { transformations: true })
  }, PURGE),
  ex('remove', 'Delete file', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.remove(['folder/avatar1.png'])
  }),
  ex('remove', 'Delete a specific object version', async (ctx) => {
    const x = await withFile(ctx)
    return x.from.remove([{ path: 'folder/avatar1.png', versionId: 'noncurrent-version-id' }])
  }),
  ex('update', 'Update file', async (ctx) => {
    const x = await withFile(ctx, 'public/avatar1.png', PNG)
    return x.from.update('public/avatar1.png', new Blob([PNG], { type: 'image/png' }), { cacheControl: '3600' })
  }),
  ex('update', 'Update file using `ArrayBuffer` from base64 file data', async (ctx) => {
    const x = await withFile(ctx, 'public/avatar1.png', PNG)
    const buf = PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength)
    return x.from.update('public/avatar1.png', buf, { contentType: 'image/png' })
  }),
  ex('updateBucket', 'Update bucket', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.updateBucket(x.b, { public: false, allowedMimeTypes: ['image/png'], fileSizeLimit: 1024 })
  }),
  ex('updateBucketLifecycle', 'Replace lifecycle configuration', async (ctx) => {
    const x = await bucket(ctx)
    return x.c.storage.updateBucketLifecycle(x.b, {
      rules: [{ id: 'expire-history', status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 30, newerNoncurrentVersions: 2 } }],
    })
  }, LIFE),
  ex('upload', 'Upload file', async (ctx) => {
    const x = await bucket(ctx)
    return x.from.upload('public/avatar1.png', new Blob([PNG], { type: 'image/png' }), { cacheControl: '3600', upsert: false })
  }),
  ex('upload', 'Upload file using `ArrayBuffer` from base64 file data', async (ctx) => {
    const x = await bucket(ctx)
    const buf = PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength)
    return x.from.upload('public/avatar1.png', buf, { contentType: 'image/png' })
  }),
  ex('upload', 'Handling errors', async (ctx) => {
    const x = await bucket(ctx)
    await x.from.upload('public/avatar1.png', new Blob([PNG], { type: 'image/png' }))
    return x.from.upload('public/avatar1.png', new Blob([PNG], { type: 'image/png' }))
  }),
  ex('uploadToSignedUrl', 'Upload to a signed URL', async (ctx) => {
    const x = await bucket(ctx)
    const s = await x.from.createSignedUploadUrl('folder/cat.jpg')
    return x.from.uploadToSignedUrl('folder/cat.jpg', s.data?.token, new Blob(['cat'], { type: 'image/jpeg' }))
  }),
]
