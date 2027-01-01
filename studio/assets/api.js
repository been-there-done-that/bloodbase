// Same-origin API client. The browser never holds a service key.

export async function api(path) {
  const res = await fetch(path, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' }
  });
  checkSignedOut(res, path);
  const data = await safeJson(res);
  if (!res.ok) {
    const err = new Error(data?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.error || 'request_failed';
    throw err;
  }
  return data;
}

export async function post(path, value) {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Bloodbase': '1'
    },
    body: JSON.stringify(value ?? {})
  });
  checkSignedOut(res, path);
  const data = await safeJson(res);
  if (!res.ok) {
    const err = new Error(data?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.error || 'request_failed';
    err.detail = data?.detail;
    err.hint = data?.hint;
    err.retry_s = data?.retry_s;
    err.retryAfter = data?.retry_s;
    throw err;
  }
  return data;
}

// A session that ended while the page was open sends the person back to sign in.
function checkSignedOut(res, path) {
  if (res.status === 401 && !path.startsWith('/api/login')) window.dispatchEvent(new Event('bb:signed-out'));
}

async function safeJson(res) {
  try { return await res.json(); } catch (_) { return null; }
}

export function qs(params) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    for (const v of Array.isArray(value) ? value : [value]) parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}
