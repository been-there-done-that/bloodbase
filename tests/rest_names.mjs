// Names that could collide inside one statement, compared with PostgREST on the same database.
// Usage: load tests/rest_names.sql into an empty database, start PostgREST (v14.18) and our server on it
// (schema test, PGRST_DB_AGGREGATES_ENABLED=true), then: node tests/rest_names.mjs <official url> <our url>
// Where PostgREST itself refuses, our answer is checked against the rows written down here.
const [,, A, B] = process.argv, L = 'l'.repeat(63)
const paths = ['people?select=name,boss(name)&order=id', 'people?select=name,people(name)&order=id', 'people?select=name,boss:people!boss(name,boss:people!boss(name))&order=id',
 'people?select=name,following:people!follows(name)&order=id', 'people?select=name,x:people!fa(name)&order=id', 'people?select=name,following:people!follows!inner(name)&order=id',
 'people?select=name,f:follows!fa(since,who:people!fb(name,f:follows!fa(since,who:people!fb(name))))&order=id', 'people?select=name,a:follows!fa(since),b:follows!fb(since)&order=id',
 'people?select=name,following:people!follows(name,following:people!follows(name))&order=id', 'people?select=name,following:people!follows(name)&following.name=eq.cy&order=id', 'people?select=name,following:people!follows!inner(name)&following.name=eq.cy&order=id',
 'people?select=name,...people!boss(bossname:name)&order=id', 'people?select=name,follows!fa(count)&order=id',
 'projects?select=name,tasks(title,projects_1,projects(name,tasks(title)))&order=id', 'projects?select=name,projects_1(name,projects(name))&order=id', 'projects_1?select=name,projects(name,projects_1(name),tasks(title))&order=id', 'tasks?select=title,projects(name,projects_1(name))&order=projects(name).desc,id', 'projects?select=*,tasks(*),projects_1(*)&order=id', 'projects?select=name,tasks!inner(title)&tasks.projects_1=eq.y',
 `${L}?select=name,up(name)&order=id`, `${L}?select=name,up:${L}!up(name,up:${L}!up(name))&order=id`, `${L}?select=name,down:${L}!${L.slice(0, 55)}_up_fkey(name)&order=id`,
 'item?select=item,tag(tag)&order=id', 'item?select=item,tag(id,tag,item(item))&order=id', 'item?select=item,tag!inner(tag)&tag.tag=eq.red', 'item?select=*,item_tag(*,tag(*))&order=id', 'tag?select=*,item(*)&order=id', 'item?select=item&item=eq.car', 'tag?select=tag,item_tag(item(item))&order=id',
 'item?select=item,shout&order=id', 'item?select=item,shout,tags_of(tag)&order=id', 'item?shout=eq.CAR', 'tag?select=tag,item(item,shout,tags_of(tag))&order=id', 'tasks?select=title,holder(name,tasks(title))&order=id', 'item?select=item&order=shout.desc', 'pgrst_source?order=id.desc', 'pgrst_source?select=name&limit=1&offset=1', '_postgrest_t', '_postgrest_t?select=_postgrest_t', 'rpc/people_all?select=name,boss(name)&order=id', 'rpc/people_all?select=name,following:people!follows(name)&order=id', 'rpc/people?select=name,people(name)', 'rpc/people?limit=2', 'rpc/one?x=5',
 'people?select=name,following:people!follows(name)&following=not.is.null&order=id', 'people?select=name,following:people!follows(name)&following=is.null&order=id', 'people?select=name&order=id&limit=2&offset=1']
// PostgREST answers 400 or a bare string here; ours must be these rows.
const ours = new Map([
 [`${L}?select=name,up(name)&order=id`, '[{"name":"a","up":null},{"name":"b","up":{"name":"a"}},{"name":"c","up":{"name":"b"}}]'],
 [`${L}?select=name,up:${L}!up(name,up:${L}!up(name))&order=id`, '[{"name":"a","up":[{"up":[{"name":"c"}],"name":"b"}]},{"name":"b","up":[{"up":[],"name":"c"}]},{"name":"c","up":[]}]'],
 [`${L}?select=name,down:${L}!${L.slice(0, 55)}_up_fkey(name)&order=id`, '[{"name":"a","down":[{"name":"b"}]},{"name":"b","down":[{"name":"c"}]},{"name":"c","down":[]}]'],
 ['item?select=item,shout,tags_of(tag)&order=id', '[{"item":"ball","shout":"BALL","tags_of":[{"tag":"red"},{"tag":"blue"}]},{"item":"car","shout":"CAR","tags_of":[{"tag":"blue"}]}]'],
 ['tag?select=tag,item(item,shout,tags_of(tag))&order=id', null],
 ['rpc/people_all?select=name,boss(name)&order=id', '[{"name":"ann","boss":null},{"name":"bob","boss":{"name":"ann"}},{"name":"cy","boss":{"name":"ann"}},{"name":"di","boss":{"name":"bob"}}]']])
let same = 0, all = 0
for (const p of paths) for (const h of [{}, { Prefer: 'count=exact' }]) {
  all++
  const [a, b] = await Promise.all([[A, ''], [B, '/rest/v1']].map(async ([u, x]) => { const r = await fetch(u + x + '/' + p, { headers: h }); return { head: r.status + ' ' + r.headers.get('content-range'), status: r.status, body: (await r.text()).replace(/\s+/g, '') } }))
  const want = ours.get(p), ok = ours.has(p) ? b.status === 200 && (want === null || b.body === want) : a.head === b.head && a.body === b.body
  if (ok) same++; else console.log('FAIL', p.replaceAll(L, 'LONG'), h, '\n  official', a.head, a.body.slice(0, 230), '\n  ours    ', b.head, b.body.slice(0, 230))
}
console.log(`names: ${same}/${all}`); process.exit(same === all ? 0 : 1)
