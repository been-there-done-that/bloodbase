// Masks generated ids, times and tokens so two servers' answers can be compared.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const ID_KEYS = new Set(['id', 'sub', 'user_id', 'session_id', 'identity_id', 'error_id', 'provider_id', 'client_id', 'authorization_id'])
const TIME_KEYS = new Set(['created_at', 'updated_at', 'deleted_at', 'confirmed_at', 'email_confirmed_at',
  'phone_confirmed_at', 'confirmation_sent_at', 'recovery_sent_at', 'email_change_sent_at',
  'reauthentication_sent_at', 'last_sign_in_at', 'invited_at', 'banned_until', 'expires_at'])
const TOKEN_KEYS = new Set(['access_token', 'refresh_token', 'provider_token', 'provider_refresh_token',
  'token', 'token_hash', 'hashed_token', 'email_otp', 'action_link', 'client_secret', 'secret',
  'signature', 'signedUrl', 'signedURL', 'publicUrl'])
const TIME_LIKE_KEYS = new Set(['time', 'created', 'timestamp'])

function maskUrl(value, key) {
  let u
  try { u = new URL(value) } catch { return value }
  let path = u.pathname.replace(/^\/(rest|auth|storage)\/v1(?=\/|$)/, '')
  if (path === '') path = '/'
  const params = []
  for (const [k, v] of [...u.searchParams.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const lk = k.toLowerCase()
    if (lk.includes('token') || lk.includes('sig') || lk.includes('expires') || lk.includes('secret') || lk.includes('key') || lk === 'code') {
      params.push(`${k}=<masked>`)
    } else {
      params.push(`${k}=${String(v).replace(/^https?:\/\/[^/]+/, '<origin>')}`)
    }
  }
  return `<url:${path}?${params.join('&')}>`
}

export function normalize(value, key = '', seen = new WeakSet()) {
  if (value === undefined) return '<undefined>'
  if (value === null) return null
  if (ArrayBuffer.isView(value)) {
    return `<bytes:${value.byteLength}>`
  }
  if (typeof value === 'string') {
    if (TOKEN_KEYS.has(key) && !['action_link', 'signedUrl', 'signedURL', 'publicUrl', 'signature'].includes(key)) {
      if (value === '') return ''
      if (JWT.test(value)) return '<jwt>'
      if (key === 'email_otp') return /^\d{6}$/.test(value) ? '<otp6>' : `<otp-bad:${value.length}>`
      if (key === 'token_hash' || key === 'hashed_token') return '<hash>'
      return `<token:${value.length > 0}>`
    }
    if (key === 'uri' && value.startsWith('otpauth://')) {
      try {
        const u = new URL(value)
        const q = [...u.searchParams.entries()].map(([k, v]) => `${k}=${k === 'secret' ? '<masked>' : v}`).join('&')
        return `<otpauth:${u.pathname}?${q}>`
      } catch { return '<otpauth:bad>' }
    }
    if (['action_link', 'signedUrl', 'signedURL', 'publicUrl', 'url'].includes(key)) {
      if (value.startsWith('data:')) return `<data-url:${value.slice(0, value.indexOf(',') > 0 ? value.indexOf(',') : 30)}>`
      return maskUrl(value, key)
    }
    if (key === 'qr_code') return `<qr:${value.startsWith('data:') ? value.slice(5, value.indexOf(',')) : 'raw'}>`
    if (TIME_KEYS.has(key)) return TIME.test(value) ? '<time>' : `<time-bad:${String(value).slice(0, 30)}>`
    if (ID_KEYS.has(key) && UUID.test(value)) return '<uuid>'
    if (UUID.test(value)) return '<uuid>'
    if (TIME.test(value)) return '<time>'
    if (JWT.test(value)) return '<jwt>'
    return value
  }
  if (typeof value !== 'object') return value
  if (value instanceof Date) return '<date>'
  if (seen.has(value)) return '<cycle>'
  seen.add(value)
  if (value instanceof Error || (typeof value.name === 'string' && typeof value.message === 'string' && ('code' in value || 'status' in value || '__isAuthError' in value))) {
    const out = { name: value.name, message: value.message }
    for (const k of ['code', 'status', 'statusCode', 'error', 'details', 'hint', 'message', 'name']) {
      if (k in value && value[k] !== undefined && k !== 'message' && k !== 'name') out[k] = normalize(value[k], k, seen)
    }
    return out
  }
  if (Array.isArray(value)) return value.map(v => normalize(v, key, seen))
  if (value instanceof Uint8Array) return `<bytes:${value.byteLength}>`
  if (typeof value.arrayBuffer === 'function' && typeof value.type === 'string') {
    return { blobType: value.type || '', size: value.size }
  }
  const out = {}
  for (const k of Object.keys(value).sort()) {
    if (k === 'stack' || k === 'cause') continue
    let v = value[k]
    if (typeof v === 'function') continue
    if (k === 'id' && typeof v === 'string' && UUID.test(v)) {
      out[k] = '<uuid>'
    } else if (ID_KEYS.has(k) && k !== 'id' && (typeof v === 'string' || typeof v === 'number')) {
      out[k] = typeof v === 'string' && UUID.test(v) ? '<uuid>' : '<id>'
    } else if (TIME_KEYS.has(k) && v !== null && v !== undefined) {
      out[k] = typeof v === 'number' ? '<time:number>' : (typeof v === 'string' && TIME.test(v) ? '<time>' : `<time-bad:${typeof v}>`)
    } else if (TIME_LIKE_KEYS.has(k) && typeof v === 'string' && TIME.test(v)) {
      out[k] = '<time>'
    } else if (TOKEN_KEYS.has(k) && typeof v === 'string') {
      out[k] = normalize(v, k, seen)
    } else if (k === 'expires_in' && typeof v === 'number') {
      out[k] = '<duration>'
    } else if ((k === 'exp' || k === 'iat' || k === 'expires_at' || k === 'timestamp') && typeof v === 'number') {
      out[k] = '<number>'
    } else {
      out[k] = normalize(v, k, seen)
    }
  }
  return out
}

export function normalizeResult(r) {
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const o = {}
    if ('data' in r) o.data = normalize(r.data)
    if ('error' in r) o.error = normalize(r.error)
    if ('count' in r && r.count !== undefined) o.count = r.count
    return o
  }
  return normalize(r)
}

export function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
