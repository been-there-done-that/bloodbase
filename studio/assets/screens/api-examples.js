// Builds ready curl and supabase-js examples from the catalog the API page receives.
const shell = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const js = (v) => JSON.stringify(v);
const enc = (s) => encodeURIComponent(String(s));

function sampleValue(type) {
  const t = String(type || '').toLowerCase();
  if (t.endsWith('[]')) return [];
  if (t.startsWith('bool')) return true;
  if (/^(int|integer|bigint|smallint|numeric|decimal|real|double|serial|money|oid)/.test(t)) return 1;
  if (t.startsWith('json')) return {};
  if (/^(timestamp|date|time)/.test(t)) return '2027-01-01T00:00:00Z';
  if (/uuid|unique/.test(t)) return '00000000-0000-0000-0000-000000000000';
  return 'example';
}

function sampleText(type) {
  const v = sampleValue(type);
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/// Split `id integer, name text` at top-level commas, respecting parentheses.
export function parseArgs(spec) {
  const text = String(spec || '').trim();
  if (!text) return [];
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map((part, index) => {
    const p = part.trim();
    const match = p.match(/^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/);
    if (!match) return { name: `arg${index + 1}`, type: p.replace(/^(in|out|variadic)\s+/, '') };
    const clean = (match[1].startsWith('"') ? match[1].slice(1, -1).replaceAll('""', '"') : match[1]);
    return { name: clean, type: match[2].replace(/^(default|=)/, '').trim() };
  });
}

function columnsLikelyKey(rel) {
  const cols = rel.columns || [];
  return cols.find((c) => c.pk === 1) || cols.find((c) => c.pk > 0) || cols[0] || null;
}

function insertColumns(rel) {
  const cols = rel.columns || [];
  const noPk = cols.filter((c) => c.pk === 0);
  const noDefaults = noPk.filter((c) => !c.has_default);
  const chosen = (noDefaults.length ? noDefaults : noPk.length ? noPk : cols).slice(0, 4);
  return chosen;
}

function updateColumn(rel) {
  const cols = rel.columns || [];
  return cols.find((c) => c.pk === 0) || cols[0] || null;
}

function profileHeaders(schema) {
  return schema && schema !== 'public'
    ? [`-H "Accept-Profile: ${schema.replace(/"/g, '\\"')}"`, `-H "Content-Profile: ${schema.replace(/"/g, '\\"')}"`]
    : [];
}

function keyOf(data) {
  const first = (data.publishable_keys || [])[0];
  return first?.value || 'YOUR_PUBLISHABLE_KEY';
}

function curlBase(data, schema, body) {
  const lines = [`-H ${shell(`apikey: ${keyOf(data)}`)}`, `-H ${shell(`Authorization: Bearer ${keyOf(data)}`)}`];
  if (body) lines.push('-H "Content-Type: application/json"');
  lines.push(...profileHeaders(schema));
  return lines;
}

function jsClient(data, schema) {
  const base = schema && schema !== 'public' ? `supabase.schema(${js(schema)})` : 'supabase';
  return base;
}

function relationExamples(rel, data) {
  const schema = rel.schema;
  const tableUrl = `${data.rest_url}/${enc(rel.name)}`;
  const from = `${jsClient(data, schema)}.from(${js(rel.name)})`;
  const keyCol = columnsLikelyKey(rel);
  const keyVal = keyCol ? sampleValue(keyCol.type) : 1;
  const filterCol = keyCol || (rel.columns || [])[0];
  const filterVal = filterCol ? sampleValue(filterCol.type) : 1;
  const filterUrl = filterCol ? `${tableUrl}?${enc(filterCol.name)}=eq.${enc(String(filterVal))}` : tableUrl;
  const ops = [];
  ops.push({
    id: 'select', label: 'Read rows', description: 'Fetch rows, newest first when sorted.',
    curl: `curl ${shell(`${tableUrl}?select=*&limit=10`)} \\\n  ${curlBase(data, schema, false).join(' \\\n  ')}`,
    js: `const { data, error } = await ${from}\n  .select('*')\n  .limit(10);`
  });
  if (filterCol) {
    ops.push({
      id: 'filter', label: 'Filter rows', description: 'Keep rows where a column equals a value.',
      curl: `curl ${shell(`${tableUrl}?select=*&${enc(filterCol.name)}=eq.${enc(String(filterVal))}`)} \\\n  ${curlBase(data, schema, false).join(' \\\n  ')}`,
      js: `const { data, error } = await ${from}\n  .select('*')\n  .eq(${js(filterCol.name)}, ${js(filterVal)});`
    });
  }
  if (rel.kind === 'table') {
    const insertRow = {};
    for (const col of insertColumns(rel)) insertRow[col.name] = sampleValue(col.type);
    ops.push({
      id: 'insert', label: 'Add a row', description: 'Insert one row and ask for the stored copy back.',
      curl: `curl -X POST ${shell(tableUrl)} \\\n  ${curlBase(data, schema, true).join(' \\\n  ')} \\\n  -H "Prefer: return=representation" \\\n  -d ${shell(js(insertRow))}`,
      js: `const { data, error } = await ${from}\n  .insert(${js(insertRow)})\n  .select();`
    });
    const changeCol = updateColumn(rel);
    if (changeCol && keyCol) {
      const patch = {};
      patch[changeCol.name] = sampleValue(changeCol.type);
      ops.push({
        id: 'update', label: 'Change a row', description: 'Update matching rows with a patch object.',
        curl: `curl -X PATCH ${shell(filterUrl)} \\\n  ${curlBase(data, schema, true).join(' \\\n  ')} \\\n  -H "Prefer: return=representation" \\\n  -d ${shell(js(patch))}`,
        js: `const { data, error } = await ${from}\n  .update(${js(patch)})\n  .eq(${js(keyCol.name)}, ${js(keyVal)})\n  .select();`
      });
      ops.push({
        id: 'delete', label: 'Remove a row', description: 'Delete matching rows and return what was removed.',
        curl: `curl -X DELETE ${shell(filterUrl)} \\\n  ${curlBase(data, schema, false).join(' \\\n  ')} \\\n  -H "Prefer: return=representation"`,
        js: `const { data, error } = await ${from}\n  .delete()\n  .eq(${js(keyCol.name)}, ${js(keyVal)})\n  .select();`
      });
    }
  }
  return ops;
}

function functionExamples(fn, data) {
  const schema = fn.schema;
  const args = parseArgs(fn.arguments);
  const body = {};
  for (const arg of args) body[arg.name] = sampleValue(arg.type);
  const url = `${data.rest_url}/rpc/${enc(fn.name)}`;
  const jsBase = jsClient(data, schema);
  return [{
    id: 'call', label: 'Call function', description: 'Arguments are sent by name in the JSON body.',
    curl: `curl -X POST ${shell(url)} \\\n  ${curlBase(data, schema, true).join(' \\\n  ')} \\\n  -d ${shell(js(body))}`,
    js: `const { data, error } = await ${jsBase}.rpc(${js(fn.name)}, ${js(body)});`
  }];
}

export function clientSetup(data) {
  return `import { createClient } from '@supabase/supabase-js';\n\nconst supabase = createClient(${js(data.url)}, ${js(keyOf(data))});`;
}

export function examplesFor(item, data) {
  return item.kind === 'function' ? functionExamples(item, data) : relationExamples(item, data);
}
