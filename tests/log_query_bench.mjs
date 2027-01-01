// Measures a hardest-filter log query over a full 20,000-entry ring beside 200 ordinary requests.
// Usage: node tests/log_query_bench.mjs <url> (server needs LOGS_KEEP>=20000)
import { performance } from 'node:perf_hooks';
const base = process.argv[2] || 'http://127.0.0.1:8147';
const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
const call = async (query, limit = 200) => {
  const r = await fetch(base + '/api/logs/query', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ query, limit, range: 0 }) });
  return { status: r.status, data: await r.json() };
};
const run = async (n, mark = false) => {
  for (let start = 0; start < n; start += 100) {
    const batch = [];
    for (let i = start; i < Math.min(n, start + 100); i++) {
      const path = mark && i >= 300 && i < 310 ? '/health?zz_deep_bench=1' : `/health?bench=${i}`;
      batch.push(fetch(base + path).then((r) => r.arrayBuffer()));
    }
    await Promise.all(batch);
  }
};
const t0 = performance.now();
await run(20_000, true);
console.log(`filled 20000 entries in ${(performance.now() - t0).toFixed(0)} ms`);
const hardest = 'query ~ "zz_deep_bench" and duration >= 0us and bytes >= 0 and service = health and status = 200 and not method = POST and not agent = bot';
let res = await call(hardest);
console.log('hardest filter:', res.status, { matched: res.data.matched, shown: res.data.entries?.length, has_more: res.data.has_more, scanned: res.data.scanned, total: res.data.total, truncated: res.data.truncated });
const times = [];
for (let k = 0; k < 3; k++) {
  const a = performance.now();
  res = await call(hardest);
  times.push(performance.now() - a);
}
console.log('query times ms:', times.map((x) => x.toFixed(2)).join(', '));
const ordinary = [];
const qa = performance.now();
const queryP = call(hardest).then((r) => { const qms = performance.now() - qa; res = r; return qms; });
const reqs = [];
for (let i = 0; i < 200; i++) {
  const a = performance.now();
  reqs.push(fetch(base + `/health?ordinary=${i}`).then((r) => r.arrayBuffer()).then(() => performance.now() - a));
}
const [queryMs, ...ordinaryTimes] = await Promise.all([queryP, ...reqs]);
ordinary.push(...ordinaryTimes);
ordinary.sort((a, b) => a - b);
console.log(`beside 200 ordinary requests: query ${queryMs.toFixed(2)} ms, matched=${res.data.matched}, shown=${res.data.entries?.length}`);
console.log(`ordinary p50=${ordinary[100].toFixed(2)} ms p95=${ordinary[190].toFixed(2)} ms slowest=${ordinary[199].toFixed(2)} ms`);
