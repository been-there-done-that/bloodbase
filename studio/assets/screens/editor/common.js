// What the parts of the Table Editor share: server calls, value forms and SQL text for exports.
import { api, post, qs } from '../../api.js';

export const loadTables = (schema) => api(`/api/editor/tables${qs({ schema })}`);
export const loadMeta = (schema, table) => api(`/api/editor/meta${qs({ schema, table })}`);
export const loadTypes = () => api('/api/editor/types');
export const loadDefinition = (schema, table) => api(`/api/editor/definition${qs({ schema, table })}`);
export const ddl = (body) => post('/api/editor/ddl', body);

export const isView = (kind) => kind === 'v' || kind === 'm';
export const primaryKey = (meta) => meta.columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
export const isJsonKind = (col) => col.kind === 'json' || col.kind === 'array';

export function display(value, col) {
  if (value === null || value === undefined) return 'NULL';
  if (col.kind === 'bool') return value.toUpperCase();
  return value;
}

/// The JSON form of one value. JSON columns and arrays are spliced in as typed, so that long
/// numbers keep every digit; an array may also be written the PostgreSQL way: {a,b}.
export function jsonValue(col, text) {
  if (text === null) return 'null';
  if (col.kind === 'array' && !text.trim().startsWith('[')) return JSON.stringify(text);
  if (isJsonKind(col)) {
    try { JSON.parse(text); } catch (_) { throw new Error(`${col.name}: this is not valid JSON.`); }
    return text;
  }
  return JSON.stringify(text);
}

/// An object as JSON text from [column, text] pairs.
export function jsonObject(pairs) {
  return `{${pairs.map(([col, text]) => `${JSON.stringify(col.name)}:${jsonValue(col, text)}`).join(',')}}`;
}

/// The primary key of a row (an array of texts in column order) as JSON text.
export function keyJson(meta, row) {
  return jsonObject(primaryKey(meta).map((c) => [c, row[meta.columns.indexOf(c)]]));
}

export function keyFilters(meta, row) {
  return primaryKey(meta).map((c) => ({ column: c.name, op: '=', value: row[meta.columns.indexOf(c)] }));
}

export const ident = (name) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`);
const literal = (text) => `'${text.replaceAll("'", "''")}'`;

/// A JSON array as PostgreSQL writes arrays: {a,"b c",NULL}.
export function pgArray(value) {
  if (value === null) return 'NULL';
  if (Array.isArray(value)) return `{${value.map(pgArray).join(',')}}`;
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function sqlValue(col, text) {
  if (text === null) return 'null';
  if (col.kind === 'array') {
    try { return literal(pgArray(JSON.parse(text))); } catch (_) { return literal(text); }
  }
  return literal(text);
}

/// Re-indent JSON as text without parsing it, so numbers and escapes keep every character.
export function formatJson(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      let esc = false;
      while (j < text.length) {
        if (esc) esc = false;
        else if (text[j] === '\\') esc = true;
        else if (text[j] === '"') break;
        j++;
      }
      if (j >= text.length) return text;
      tokens.push(text.slice(i, j + 1));
      i = j + 1;
    } else if ('{}[],:'.includes(c)) {
      tokens.push(c);
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      let j = i;
      while (j < text.length && !/[\s{}\[\],:]/.test(text[j])) j++;
      tokens.push(text.slice(i, j));
      i = j;
    }
  }
  let out = '';
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const next = tokens[k + 1] || '';
    if (t === '{' || t === '[') {
      depth++;
      out += t;
      if (next !== '}' && next !== ']') out += '\n' + '  '.repeat(depth);
    } else if (t === '}' || t === ']') {
      depth = Math.max(0, depth - 1);
      if (!out.endsWith('\n') && !out.endsWith('{') && !out.endsWith('[')) out += '\n' + '  '.repeat(depth);
      out += t;
      if (next && next !== ',' && next !== '}' && next !== ']') out += '\n' + '  '.repeat(depth);
    } else if (t === ',') {
      out += ',\n' + '  '.repeat(depth);
    } else if (t === ':') {
      out = out.replace(/[ \t]+$/, '') + ': ';
    } else {
      out += t + (next === ',' || next === '}' || next === ']' ? '' : ' ');
    }
  }
  return out;
}

/// `safe` prefixes cells starting with = + - @ or tab with ', for spreadsheet viewers.
export function toCsv(columns, rows, { safe = false } = {}) {
  const field = (v) => {
    if (v === null) return '';
    let s = v;
    if (safe && typeof s === 'string' && /^[=+\-@\t]/.test(s)) s = "'" + s;
    return s === '' || /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [columns.map((c) => field(c.name)).join(','), ...rows.map((r) => r.map(field).join(','))].join('\n') + '\n';
}

export function toSql(schema, table, columns, rows) {
  const target = `${ident(schema)}.${ident(table)}`;
  const names = columns.map((c) => ident(c.name)).join(', ');
  return rows.map((r) => `insert into ${target} (${names}) values (${r.map((v, i) => sqlValue(columns[i], v)).join(', ')});`).join('\n') + '\n';
}

/// One cell in the requested copy format: CSV field, JSON object or SQL literal.
export function copyCell(col, value, format) {
  if (format === 'csv') return value === null ? '' : value === '' || /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  if (format === 'json') return toJson([col], [[value]]).trim();
  return sqlValue(col, value);
}

export function toJson(columns, rows) {
  const one = (r) => `{${columns.map((c, i) => {
    const v = r[i];
    if (v === null) return `${JSON.stringify(c.name)}:null`;
    if (isJsonKind(c) || (c.kind === 'bool') || (c.kind === 'number' && /^-?\d{1,15}(\.\d+)?$/.test(v))) return `${JSON.stringify(c.name)}:${v}`;
    return `${JSON.stringify(c.name)}:${JSON.stringify(v)}`;
  }).join(',')}}`;
  return `[${rows.map(one).join(',\n ')}]\n`;
}
