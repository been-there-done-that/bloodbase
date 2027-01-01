// Calls to the auth and storage services through the dashboard session. Their errors carry
// `msg` or `message`; no key is ever held here.

export function headers(extra = {}) {
  // The auth service only looks for the header; the role comes from the session on the server.
  return { 'X-Bloodbase': '1', Authorization: 'Dashboard', ...extra };
}

export async function svc(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: headers(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* an empty or plain reply */ }
  if (res.ok) return data;
  if (res.status === 401) window.dispatchEvent(new Event('bb:signed-out'));
  const err = new Error(data?.msg || data?.message || `The request failed (${res.status})`);
  err.status = res.status;
  err.code = data?.error_code || data?.error || '';
  throw err;
}
