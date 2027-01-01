// When does a token end or start? The REST API allows 30 seconds of clock difference, every other
// service none. The expected answers were measured on the official services.
// BASE=<server> JWT_SECRET=<its secret> node tests/token_times.mjs
import { createHmac } from 'node:crypto';
const base = process.env.BASE || 'http://127.0.0.1:8141'; const secret = process.env.JWT_SECRET;
if (!secret) { console.error('JWT_SECRET is missing'); process.exit(2); }
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (claims, key = secret, alg = 'HS256') => {
  const text = `${b64({ alg, typ: 'JWT' })}.${b64({ role: 'service_role', ...claims })}`;
  return `${text}.${createHmac('sha256', key).update(text).digest('base64url')}`;
};
const good = token({ exp: 4102444800 });
const ask = async (path, bearer, init = {}) => {
  const r = await fetch(base + path, { ...init, headers: { apikey: good, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } });
  return { status: r.status, text: await r.text() };
};
const services = {
  storage: (t) => ask('/storage/v1/bucket', t),
  auth: (t) => ask('/auth/v1/admin/users?per_page=1', t),
  realtime: (t) => ask('/realtime/v1/api/broadcast', t, { method: 'POST', body: '{"messages":[{"topic":"zz_times","event":"e","payload":{}}]}' }),
  rest: (t) => ask('/rest/v1/zz_no_such_table', t),
};
const ok = { storage: 200, auth: 200, realtime: 202, rest: 404 };
const no = { storage: 400, auth: 403, realtime: 401, rest: 401 };
const cases = [
  ['valid', (n) => ({ iat: n, exp: n + 60 }), ''],
  ['ends this second', (n) => ({ exp: n }), 'storage auth realtime'],
  ['ended 20 s ago', (n) => ({ exp: n - 20 }), 'storage auth realtime'],
  ['ended 40 s ago', (n) => ({ exp: n - 40 }), 'storage auth realtime rest'],
  ['issued in 20 s', (n) => ({ iat: n + 20, exp: n + 900 }), ''],
  ['issued in 90 s', (n) => ({ iat: n + 90, exp: n + 900 }), 'rest'],
  // The official realtime ignores nbf; here it counts.
  ['starts in 20 s', (n) => ({ nbf: n + 20, exp: n + 900 }), 'storage auth realtime'],
  ['starts in 90 s', (n) => ({ nbf: n + 90, exp: n + 900 }), 'storage auth realtime rest'],
];
let passed = 0, failed = 0;
const check = (name, yes, seen) => { if (yes) passed++; else { failed++; console.log(`FAIL ${name}: ${seen}`); } };
for (const [name, claims, refusedBy] of cases) {
  await new Promise((r) => setTimeout(r, 1020 - (Date.now() % 1000)));
  const t = token(claims(Math.floor(Date.now() / 1000)));
  await Promise.all(Object.entries(services).map(async ([service, go]) => {
    const want = refusedBy.split(' ').includes(service) ? no[service] : ok[service];
    const r = await go(t);
    check(`${service}: ${name}`, r.status === want, `${r.status}, wanted ${want}: ${r.text.slice(0, 160)}`);
  }));
}
const now = Math.floor(Date.now() / 1000);
for (const [name, t, message] of [
  ['expired', token({ exp: now - 50 }), '"exp" claim timestamp check failed'],
  ['not started', token({ nbf: now + 50, exp: now + 99 }), '"nbf" claim timestamp check failed'],
  ['wrong key', token({ exp: now + 99 }, 'another key'), 'signature verification failed'],
  ['not a token', 'abc', 'Invalid Compact JWS'],
  ['no header', 'a.b.c', 'JWS Protected Header is invalid'],
  ['alg none', token({ exp: now + 99 }, secret, 'none'), '"alg" (Algorithm) Header Parameter value not allowed'],
]) {
  const r = await services.storage(t);
  const want = JSON.stringify({ statusCode: '403', error: 'Unauthorized', message, code: 'AccessDenied' });
  check(`storage answer: ${name}`, r.status === 400 && r.text === want, `${r.status} ${r.text}`);
}
console.log(`${passed}/${passed + failed} token checks`);
process.exit(failed ? 1 : 0);
