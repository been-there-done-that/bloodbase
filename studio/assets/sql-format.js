// A conservative SQL formatter. It rewrites whitespace and the case of keywords only:
// every string, dollar quote, comment, operator, cast, parameter and quoted identifier
// is copied byte for byte. The token stream of the result is compared with the input
// before the caller is allowed to replace the text.

const KEYWORDS = new Set(('add all alter analyze and any array as asc authorization begin between both by cascade case cast check collate column commit concurrently constraint create cross ' +
  'current default deferrable delete desc distinct do drop else end enable disable except exists explain extension false fetch filter for foreign from full function grant group ' +
  'having if ilike in index inherit inner insert intersect into is join key lateral leading left level like limit materialized natural new not null offset old on only or order outer ' +
  'over overlaps partition permissive placing policy primary procedure references rename replace restrictive restrict return returning returns revoke right role rollback row rows ' +
  'schema security select sequence set show similar some table temp temporary then to trailing trigger true truncate type union unique update using vacuum values view when where window with ' +
  'language immutable stable volatile definer invoker setof declare loop raise notice exception while foreach qualify generate generated identity serial bigint bigserial bit bool boolean ' +
  'box bytea char character cidr date decimal double float float4 float8 inet int int2 int4 int8 integer interval json jsonb money numeric oid real record serial smallint text time ' +
  'timestamp timestamptz timetz tsvector uuid varchar void xml precision zone without varying').split(' '));

// Words that can start a new line of a statement.
const CLAUSES = new Set('select from where group having order limit offset fetch union intersect except join inner left right full cross natural on using returning values set insert update delete into with window qualify begin commit rollback create alter drop grant revoke explain do declare case'.split(' '));
const JOINS = new Set('inner left right full cross natural'.split(' '));
const SUBQUERY = new Set('select with'.split(' '));

/// Tokens `{ type, start, end }` covering all of `text`. Unfinished quotes or comments throw.
export function tokenize(text) {
  const out = [];
  let i = 0;
  const push = (type, end) => { out.push({ type, start: i, end }); i = end; };
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      push('space', j);
      continue;
    }
    if (c === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i + 2);
      push('line_comment', nl < 0 ? text.length : nl);
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth) {
        if (text.startsWith('*/', j)) { depth--; j += 2; }
        else if (text.startsWith('/*', j)) { depth++; j += 2; }
        else j++;
      }
      if (depth) throw new Error('An unfinished block comment was left in the query.');
      push('block_comment', j);
      continue;
    }
    if (c === "'" || ((c === 'E' || c === 'e') && text[i + 1] === "'")) {
      const esc = c !== "'";
      let j = i + (esc ? 2 : 1);
      let closed = false;
      while (j < text.length) {
        if (esc && text[j] === '\\') { j += 2; continue; }
        if (text[j] === "'") {
          if (text[j + 1] === "'") { j += 2; continue; }
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) throw new Error('An unfinished string was left in the query.');
      push('string', j);
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') { j += 2; continue; }
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) throw new Error('An unfinished quoted identifier was left in the query.');
      push('quoted', j);
      continue;
    }
    if (c === '$') {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(text.slice(i));
      if (tag) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        if (end < 0) throw new Error('An unfinished dollar-quoted string was left in the query.');
        push('dollar', end + tag[0].length);
        continue;
      }
      const param = /^\$\d+/.exec(text.slice(i));
      if (param) { push('param', i + param[0].length); continue; }
    }
    const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (num) { push('number', i + num[0].length); continue; }
    const word = /^[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/.exec(text.slice(i));
    if (word) { push(KEYWORDS.has(word[0].toLowerCase()) ? 'keyword' : 'word', i + word[0].length); continue; }
    const two = text.slice(i, i + 2);
    if (two === '::' || two === '->' || two === '||' || two === '!=' || two === '<>' || two === '<=' || two === '>=' || two === ':=' || two === '@>' || two === '<@' || two === '??') {
      push('op', i + (two === '->' && text[i + 2] === '>' ? 3 : 2));
      continue;
    }
    push('punct', i + 1);
  }
  return out;
}

/// The tokens that carry meaning, with keyword case normalised, spaces left out.
export function significant(tokens, text) {
  const out = [];
  for (const t of tokens) {
    if (t.type === 'space') continue;
    const raw = text.slice(t.start, t.end);
    out.push(`${t.type}:${t.type === 'keyword' ? raw.toLowerCase() : raw}`);
  }
  return out;
}

const joinable = (rawTokens, text) => {
  const out = [];
  let gap = false;
  for (const t of rawTokens) {
    if (t.type === 'space') { gap = true; continue; }
    const raw = text.slice(t.start, t.end);
    out.push({ type: t.type, text: t.type === 'keyword' ? raw.toLowerCase() : raw, start: t.start, end: t.end, gap });
    gap = false;
  }
  return out;
};

/// Match parentheses and decide which groups deserve their own lines.
function groups(tokens) {
  const stack = [];
  const block = new Map();
  const open = new Map();
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.text === '(') {
      stack.push({ k, depth, comma: false, select: false });
      depth++;
    } else if (t.text === ')' && stack.length) {
      const top = stack.pop();
      depth = top.depth;
      block.set(top.k, top.comma || top.select);
      open.set(k, top.k);
    } else if (t.text === ',' && stack.length) {
      stack[stack.length - 1].comma = true;
    } else if (t.type === 'keyword' && SUBQUERY.has(t.text) && stack.length) {
      stack[stack.length - 1].select = true;
    }
  }
  return { block, open };
}

const needsSpace = (a, b) => {
  if (!a || !b) return false;
  if (b.text === ',' || b.text === ';' || b.text === ')' || b.text === ']' || b.text === '.' || b.text === '::' || b.text === '->' || b.text === '->>') return false;
  if (b.text === '(' && a.type === 'word' && !b.gap) return false;
  if (a.text === '(' || a.text === '[' || a.text === '.' || a.text === '::') return false;
  return true;
};

function join(pieces) {
  let out = '';
  let prev = null;
  for (const p of pieces) {
    if (needsSpace(prev, p)) out += ' ';
    out += p.text;
    prev = p;
  }
  return out.replace(/ +$/, '');
}

const indentOf = (n) => '  '.repeat(Math.max(0, n));

/// Formats `text` and returns it, or throws with a message when the text cannot be formatted.
export function formatSql(text) {
  const rawTokens = tokenize(text);
  const tokens = joinable(rawTokens, text);
  // Blank lines between statements are the only layout from the input that is kept.
  const blankBefore = new Map();
  let pending = 0;
  for (const t of rawTokens) {
    if (t.type === 'space') {
      const nl = (text.slice(t.start, t.end).match(/\n/g) || []).length;
      pending = nl >= 2 ? pending + 1 : 0;
    } else {
      if (pending) blankBefore.set(t.start, pending);
      pending = 0;
    }
  }
  const { block, open } = groups(tokens);
  const lines = [];
  let cur = [];
  let force = false;
  let nextIndent = 0;
  let afterSemi = false;
  let prevWord = '';
  let scope = { paren: 0, base: 0, body: 1, sub: false, list: false };
  const stack = [];
  const cases = [];
  let lineIndent = 0;
  const emit = () => {
    if (cur.length) lines.push(indentOf(lineIndent) + join(cur));
    cur = [];
    force = false;
  };
  const begin = (level) => { emit(); lineIndent = level; };
  const LIST_AFTER = new Set('select with values set returning'.split(' '));

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const lower = t.type === 'keyword' ? t.text : '';
    const s = t.text;

    if (afterSemi) {
      afterSemi = false;
      stack.length = 0;
      cases.length = 0;
      scope = { paren: 0, base: 0, body: 1, sub: false, list: false };
      if ((blankBefore.get(t.start) ?? 0) >= 1) lines.push('');
    }
    if (t.type === 'line_comment') {
      emit();
      lines.push(indentOf(lineIndent) + s);
      force = true;
      nextIndent = scope.list ? scope.base : scope.body;
      continue;
    }
    if (t.type === 'block_comment' && s.includes('\n')) {
      emit();
      const parts = s.split('\n');
      lines.push(indentOf(lineIndent) + parts[0]);
      for (let p = 1; p < parts.length; p++) lines.push(parts[p]);
      force = true;
      nextIndent = scope.list ? scope.base : scope.body;
      prevWord = '';
      continue;
    }
    if (force) begin(nextIndent);

    const clause = lower && CLAUSES.has(lower);
    const joinStarter = lower && JOINS.has(lower);
    const breakClause = clause && (
      scope.paren === 0
        ? !joinStarter && !(lower === 'join' && JOINS.has(prevWord)) && !(lower === 'into' && prevWord === 'insert')
        : (scope.sub || SUBQUERY.has(lower)) && cur.length > 0
    );
    if (s === ';') {
      cur.push(t);
      emit();
      afterSemi = true;
      prevWord = '';
      continue;
    }
    if (s === ')' && open.has(k) && block.get(open.get(k))) {
      emit();
      const parent = stack.pop();
      if (parent) { scope = parent.scope; lineIndent = parent.lineIndent; }
      cur.push(t);
      force = false;
      prevWord = '';
      continue;
    }
    if (s === '(') {
      cur.push(t);
      if (block.get(k)) {
        stack.push({ scope, lineIndent });
        scope = { paren: scope.paren + 1, base: lineIndent + 1, body: lineIndent + 2, sub: true, list: true };
        force = true;
        nextIndent = scope.base;
      }
      prevWord = '';
      continue;
    }
    if (breakClause && cur.length) {
      emit();
      lineIndent = scope.base;
      if (scope.paren === 0) scope.body = 1;
      if (scope.paren > 0 && SUBQUERY.has(lower) && !scope.sub) {
        stack.push({ scope, lineIndent });
        scope = { paren: scope.paren, base: lineIndent, body: lineIndent + 1, sub: true, list: false };
      }
    }
    if (lower === 'case') cases.push(lineIndent);
    if (cases.length && (lower === 'when' || lower === 'else') && cur.length) {
      emit();
      lineIndent = cases[cases.length - 1] + 1;
    }
    if (cases.length && lower === 'end' && cur.length) {
      emit();
      lineIndent = cases.pop();
    }
    cur.push(t);
    if (s === ',') { force = true; nextIndent = scope.list ? scope.base : scope.body; }
    else if (breakClause && LIST_AFTER.has(lower)) { force = true; nextIndent = scope.body; }
    else if (cases.length && lower === 'case') { force = true; nextIndent = cases[cases.length - 1] + 1; }
    prevWord = lower || '';
  }
  emit();

  const result = lines.join('\n');
  const before = significant(rawTokens, text);
  const after = significant(tokenize(result), result);
  if (before.join('\u0000') !== after.join('\u0000')) {
    throw new Error('The formatted text does not match the original tokens; nothing was changed.');
  }
  return result.endsWith('\n') ? result : `${result}\n`;
}

/// `{ ok, text }` or `{ ok: false, reason }` for the editor to report.
export function tryFormat(text) {
  try {
    return { ok: true, text: formatSql(text) };
  } catch (err) {
    return { ok: false, reason: err.message || 'The query could not be formatted.' };
  }
}
