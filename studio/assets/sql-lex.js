// A small PostgreSQL tokenizer of our own: colouring, statements and destructive operations.

const KEYWORDS = new Set(('add all alter analyze and any array as asc authorization begin between both by cascade case cast check collate column commit concurrently constraint create cross ' +
  'current default deferrable delete desc distinct do drop else end enable disable except exists explain extension false fetch filter for foreign from full function grant group ' +
  'having if ilike in index inherit inner insert intersect into is join key lateral leading left level like limit materialized natural new not null offset old on only or order outer ' +
  'over overlaps partition permissive placing policy primary procedure references rename replace restrictive restrict return returning returns revoke right role rollback row rows ' +
  'schema security select sequence set show similar some table temp temporary then to trailing trigger true truncate type union unique update using vacuum values view when where window with ' +
  'language immutable stable volatile definer invoker setof declare loop raise notice exception while foreach').split(' '));
const TYPES = new Set(('bigint bigserial bit bool boolean box bytea char character cidr date decimal double float float4 float8 inet int int2 int4 int8 integer interval json jsonb ' +
  'money numeric oid real record serial smallint text time timestamp timestamptz timetz tsvector uuid varchar void xml precision zone without varying').split(' '));

const rules = [
  ['space', /\s+/y],
  ['comment', /--[^\n]*/y],
  ['string', /[eE]'(?:\\[\s\S]|''|[^'\\])*'?/y],
  ['string', /'(?:''|[^'])*'?/y],
  ['quoted', /"(?:""|[^"])*"?/y],
  ['dollar', /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y],
  ['param', /\$\d+/y],
  ['number', /\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+/y],
  ['word', /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y],
  ['punct', /[();,]/y],
  ['other', /[\s\S]/y]
];

function blockComment(text, at) {
  let depth = 1;
  let i = at + 2;
  while (i < text.length && depth) {
    if (text.startsWith('*/', i)) { depth--; i += 2; } else if (text.startsWith('/*', i)) { depth++; i += 2; } else i++;
  }
  return i;
}

/// Tokens `{ type, start, end }` covering all of the text.
export function tokenize(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('/*', i)) { const end = blockComment(text, i); out.push({ type: 'comment', start: i, end }); i = end; continue; }
    for (const [type, re] of rules) {
      re.lastIndex = i;
      const m = re.exec(text);
      if (!m) continue;
      let end = i + m[0].length;
      let kind = type;
      if (type === 'dollar') {
        const close = text.indexOf(m[0], end);
        end = close < 0 ? text.length : close + m[0].length;
        kind = 'string';
      } else if (type === 'word') {
        const lower = m[0].toLowerCase();
        if (KEYWORDS.has(lower)) kind = 'keyword';
        else if (TYPES.has(lower)) kind = 'type';
        else if (text[end] === '(') kind = 'call';
      }
      out.push({ type: kind, start: i, end });
      i = end;
      break;
    }
  }
  return out;
}

/// The statements as lists of `{ word, depth }`, comments and literals left out.
export function statementWords(text) {
  const out = [];
  let words = [];
  let depth = 0;
  for (const t of tokenize(text)) {
    const s = text.slice(t.start, t.end);
    if (s === '(') depth++;
    else if (s === ')') depth = Math.max(0, depth - 1);
    else if (s === ';' && depth === 0) { if (words.length) out.push(words); words = []; }
    else if (t.type === 'keyword' || t.type === 'word' || t.type === 'type' || t.type === 'call' || t.type === 'quoted') words.push({ word: t.type === 'quoted' ? '"' : s.toLowerCase(), depth });
  }
  if (words.length) out.push(words);
  return out;
}

/// What in the text destroys data: a list of short descriptions, empty when nothing does.
export function destructive(text) {
  const found = new Set();
  for (const words of statementWords(text)) {
    const first = words[0].word;
    if (first === 'explain' && !words.some((w) => w.word === 'analyze')) continue;
    for (let i = 0; i < words.length; i++) {
      const { word, depth } = words[i];
      const next = words[i + 1]?.word;
      if (word === 'drop' && (i === 0 || first === 'alter') && !(first === 'alter' && ['default', 'not', 'identity', 'expression'].includes(next))) found.add('DROP');
      else if (word === 'truncate' && (i === 0 || first === 'explain')) found.add('TRUNCATE');
      else if ((word === 'delete' || word === 'update') && ['with', 'delete', 'update', 'explain'].includes(first)) {
        const before = words[i - 1]?.word;
        // `on delete cascade`, `for update` and `do update` are not statements of their own.
        if (['on', 'for', 'do', 'key'].includes(before)) continue;
        const where = words.slice(i + 1).some((w) => w.word === 'where' && w.depth === depth);
        if (!where) found.add(`${word.toUpperCase()} without WHERE`);
      }
    }
  }
  return [...found];
}
