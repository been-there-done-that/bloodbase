// A conservative SQL formatter. It rewrites whitespace and the case of keywords only:
// every string, dollar quote, comment, operator, cast, parameter and quoted identifier
// is copied byte for byte. An independent reading of the input and the result checks
// that nothing else changed before the caller is allowed to replace the text.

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
const OP_CHARS = new Set('+-*/<>=~!@#%^&|`?'.split(''));
const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_REST = /[A-Za-z0-9_$\u0080-\uffff]/;
const WORD = /^[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/;
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;
const PREFIXED = /^(?:[Uu]&|[EeBbXxNn])(?=['"])/;

/// End of a quoted body starting at its opening quote, or -1 when it never closes.
function quote_end(text, at, quote, escape) {
  let j = at + 1;
  while (j < text.length) {
    if (escape && text[j] === '\\') { j += 2; continue; }
    if (text[j] === quote) {
      if (text[j + 1] === quote) { j += 2; continue; }
      return j + 1;
    }
    j++;
  }
  return -1;
}

/// Longest operator run as PostgreSQL's lexical rules define it: a run of operator
/// characters that never contains `--` or `/*`.
function operator_end(text, at) {
  let j = at;
  while (j < text.length && OP_CHARS.has(text[j])) {
    if (text.startsWith('--', j) || text.startsWith('/*', j)) break;
    j++;
  }
  return j;
}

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
    const prefix = PREFIXED.exec(text.slice(i))?.[0];
    if (prefix) {
      const at = i + prefix.length;
      const quote = text[at];
      const end = quote_end(text, at, quote, /^[Ee]$/.test(prefix));
      if (end < 0) throw new Error(quote === '"' ? 'An unfinished quoted identifier was left in the query.' : 'An unfinished string was left in the query.');
      push(quote === '"' ? 'quoted' : 'string', end);
      continue;
    }
    if (c === "'" || c === '"') {
      const end = quote_end(text, i, c, false);
      if (end < 0) throw new Error(c === '"' ? 'An unfinished quoted identifier was left in the query.' : 'An unfinished string was left in the query.');
      push(c === '"' ? 'quoted' : 'string', end);
      continue;
    }
    if (c === '$') {
      const tag = DOLLAR_TAG.exec(text.slice(i));
      if (tag) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        if (end < 0) throw new Error('An unfinished dollar-quoted string was left in the query.');
        push('dollar', end + tag[0].length);
        continue;
      }
      const param = /^\$\d+/.exec(text.slice(i));
      if (param) { push('param', i + param[0].length); continue; }
    }
    if (text.startsWith('..', i) || text.startsWith('::', i) || text.startsWith(':=', i)) {
      push('punct', i + 2);
      continue;
    }
    const num = /^(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (num) { push('number', i + num[0].length); continue; }
    const word = WORD.exec(text.slice(i));
    if (word) { push(KEYWORDS.has(word[0].toLowerCase()) ? 'keyword' : 'word', i + word[0].length); continue; }
    // Named parameter or psql-style `:name` marker: the prefix touches its name.
    if (c === ':' && WORD_START.test(text[i + 1] ?? '')) {
      let j = i + 2;
      while (j < text.length && WORD_REST.test(text[j])) j++;
      push('named', j);
      continue;
    }
    // Backslash command: everything up to the next space stays one piece.
    if (c === '\\') {
      let j = i + 1;
      while (j < text.length && !/\s/.test(text[j])) j++;
      push('psql', j);
      continue;
    }
    if (OP_CHARS.has(c)) {
      const end = operator_end(text, i);
      const raw = text.slice(i, end);
      push(raw === '=>' ? 'punct' : 'op', end);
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
  let gap = '';
  for (const t of rawTokens) {
    if (t.type === 'space') { gap += text.slice(t.start, t.end); continue; }
    const raw = text.slice(t.start, t.end);
    out.push({ type: t.type, text: t.type === 'keyword' ? raw.toLowerCase() : raw, start: t.start, end: t.end, gap: gap.length > 0, nl: gap.includes('\n') });
    gap = '';
  }
  return out;
};

/// An independent reading of two SQL texts: whitespace may differ only where the main rule
/// allows (after a comma or semicolon, around parentheses), letters may differ only in case
/// and only outside quotes, and every other byte must be equal.
export function sameSql(a, b) {
  // Its own small scanner; it does not use `tokenize`.
  const read = (s, i) => {
    const c = s[i];
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      return { kind: 'space', end: j, raw: s.slice(i, j) };
    }
    if (c === '-' && s[i + 1] === '-') {
      const nl = s.indexOf('\n', i + 2);
      const end = nl < 0 ? s.length : nl;
      return { kind: 'literal', end, raw: s.slice(i, end) };
    }
    if (c === '/' && s[i + 1] === '*') {
      let depth = 1, j = i + 2;
      while (j < s.length && depth) {
        if (s.startsWith('*/', j)) { depth--; j += 2; }
        else if (s.startsWith('/*', j)) { depth++; j += 2; }
        else j++;
      }
      return { kind: 'literal', end: j, raw: s.slice(i, j) };
    }
    const prefix = /^(?:[Uu]&|[EeBbXxNn])(?=['"])/.exec(s.slice(i))?.[0];
    if (prefix || c === "'" || c === '"') {
      const at = prefix ? i + prefix.length : i;
      const q = s[at];
      let j = at + 1, closed = false;
      while (j < s.length) {
        if (prefix && /^[Ee]$/.test(prefix) && s[j] === '\\') { j += 2; continue; }
        if (s[j] === q) {
          if (s[j + 1] === q) { j += 2; continue; }
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return { kind: 'literal', end: s.length, raw: s.slice(i) };
      return { kind: 'literal', end: j, raw: s.slice(i, j) };
    }
    if (c === '$') {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(s.slice(i));
      if (tag) {
        const end = s.indexOf(tag[0], i + tag[0].length);
        const stop = end < 0 ? s.length : end + tag[0].length;
        return { kind: 'literal', end: stop, raw: s.slice(i, stop) };
      }
    }
    if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < s.length && WORD_REST.test(s[j])) j++;
      return { kind: 'word', end: j, raw: s.slice(i, j) };
    }
    if (/\d/.test(c) || (c === '.' && /\d/.test(s[i + 1] ?? ''))) {
      let j = i + 1;
      while (j < s.length && (/\d/.test(s[j]) || s[j] === '.')) j++;
      if (j < s.length && /[eE]/.test(s[j])) {
        let k = j + 1;
        if (s[k] === '+' || s[k] === '-') k++;
        if (/\d/.test(s[k] ?? '')) {
          while (k < s.length && /\d/.test(s[k])) k++;
          j = k;
        }
      }
      return { kind: 'word', end: j, raw: s.slice(i, j) };
    }
    // Operator characters, special punctuation and backslash commands are compared byte for byte.
    const opChar = (ch) => OP_CHARS.has(ch) || ch === ':' || ch === '.' || ch === '\\';
    if (opChar(c)) {
      let j = i;
      while (j < s.length && opChar(s[j])) {
        if (s[j] === '-' && s.startsWith('--', j)) break;
        if (s[j] === '/' && s.startsWith('/*', j)) break;
        j++;
      }
      return { kind: 'op', end: Math.max(j, i + 1), raw: s.slice(i, Math.max(j, i + 1)) };
    }
    return { kind: 'char', end: i + 1, raw: c };
  };
  const equal = (x, y) => {
    if (x.raw.length !== y.raw.length) return false;
    for (let k = 0; k < x.raw.length; k++) {
      const p = x.raw[k], q = y.raw[k];
      if (p === q) continue;
      if (x.kind === 'word' && p.toLowerCase() === q.toLowerCase() && /^[A-Za-z]$/.test(p) && /^[A-Za-z]$/.test(q)) continue;
      return false;
    }
    return true;
  };
  const exempt = (prev, cur) => prev.raw === ',' || prev.raw === ';' || prev.raw === '('
    || prev.raw === ')' || cur.raw === '(' || cur.raw === ')';
  a = a.replace(/\s+$/, '');
  b = b.replace(/\s+$/, '');
  let ia = 0, ib = 0, prevA = null, prevB = null, gapA = null, gapB = null;
  while (ia < a.length || ib < b.length) {
    if (ia >= a.length || ib >= b.length) return false;
    const ua = read(a, ia), ub = read(b, ib);
    if (ua.kind === 'space' || ub.kind === 'space') {
      if (ua.kind === 'space' && ub.kind === 'space') {
        if (prevA) gapA = { any: true, nl: (gapA?.nl ?? false) || ua.raw.includes('\n') };
        if (prevB) gapB = { any: true, nl: (gapB?.nl ?? false) || ub.raw.includes('\n') };
        ia = ua.end; ib = ub.end;
        continue;
      }
      // White space may appear on one side only where the main rule allows it.
      const other = ua.kind === 'space' ? ub : ua;
      if (prevA && prevB && !exempt(prevA, other)) return false;
      if (ua.kind === 'space') { gapA = { any: true, nl: (gapA?.nl ?? false) || ua.raw.includes('\n') }; ia = ua.end; }
      else { gapB = { any: true, nl: (gapB?.nl ?? false) || ub.raw.includes('\n') }; ib = ub.end; }
      continue;
    }
    if (ua.kind !== ub.kind || !equal(ua, ub)) return false;
    if (prevA && prevB) {
      const ga = gapA?.any ?? false, gb = gapB?.any ?? false;
      if (!exempt(prevA, ub) && ga !== gb) return false;
      if ((gapA?.nl ?? false) && !(gapB?.nl ?? false) && (
        (prevA.kind === 'literal' && (prevA.raw.startsWith('--') || prevA.raw.startsWith('/*')))
        || (prevA.kind === 'literal' && (prevA.raw.startsWith("'") || prevA.raw.startsWith('"') || prevA.raw.startsWith('$')))
      ) && (ub.kind === 'literal' && (ub.raw.startsWith("'") || ub.raw.startsWith('$')))) return false;
    }
    prevA = ua; prevB = ub;
    ia = ua.end; ib = ub.end;
    gapA = null; gapB = null;
  }
  return true;
}

/// Longest list in parentheses that stays on one line.
const SHORT = 60;

/// Match brackets and decide which groups deserve their own lines. `flat` holds the commas that
/// end no line: those of short lists and everything in square brackets.
function groups(tokens) {
  const stack = [];
  const block = new Map();
  const open = new Map();
  const flat = new Set();
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.text === '[' && t.type !== 'quoted') {
      stack.push({ k, depth, commas: [], square: true, select: false });
    } else if (t.text === ']' && stack.length && stack[stack.length - 1].square) {
      for (const c of stack.pop().commas) flat.add(c);
    } else if (t.text === '(') {
      stack.push({ k, depth, commas: [], select: false });
      depth++;
    } else if (t.text === ')' && stack.length) {
      const top = stack.pop();
      depth = top.depth;
      const inner = tokens.slice(top.k + 1, k);
      const short = !top.select && inner.reduce((n, x) => n + x.text.length + 1, 0) <= SHORT
        && !inner.some(x => x.type.endsWith('comment') || x.text.includes('\n') || x.nl);
      block.set(top.k, top.select || (top.commas.length > 0 && !short));
      if (short) for (const c of top.commas) flat.add(c);
      open.set(k, top.k);
    } else if (t.text === ',' && stack.length) {
      stack[stack.length - 1].commas.push(k);
    } else if (t.type === 'keyword' && SUBQUERY.has(t.text) && stack.length) {
      stack[stack.length - 1].select = true;
    }
  }
  return { block, open, flat };
}

/// A line break is allowed where the input had whitespace, or at the main rule's exceptions:
/// after a comma or semicolon and around parentheses.
const canBreak = (prev, cur) => {
  if (!prev) return true;
  if (prev.text === ',' || prev.text === ';' || prev.text === '(' || prev.text === ')' || cur.text === '(' || cur.text === ')') return true;
  return cur.gap;
};

const join = (pieces) => {
  let out = '';
  for (let k = 0; k < pieces.length; k++) {
    if (k && (pieces[k].gap || pieces[k - 1].text === ',')) out += ' ';
    out += pieces[k].text;
  }
  return out.replace(/ +$/, '');
};

const indentOf = (n) => '  '.repeat(Math.max(0, n));
const literalToken = (t) => t && (t.type === 'string' || t.type === 'dollar');

/// COPY ... FROM stdin carries raw data lines and a leading backslash is a psql command:
/// neither can be touched by a SQL formatter.
function refusedSpecial(text, rawTokens) {
  let statement = [];
  const flush = () => {
    const word = (t) => t ? text.slice(t.start, t.end).toLowerCase() : '';
    for (let k = 0; k < statement.length; k++) {
      if (word(statement[k]) === 'copy') {
        for (let j = k + 1; j < statement.length; j++) {
          if (word(statement[j]) === 'from' && word(statement[j + 1]) === 'stdin') {
            throw new Error('COPY ... FROM stdin includes raw data lines; the text was left alone.');
          }
        }
      }
    }
    statement = [];
  };
  for (const t of rawTokens) {
    if (t.type === 'space') continue;
    if (t.type === 'punct' && text.slice(t.start, t.end) === ';') { flush(); continue; }
    statement.push(t);
  }
  flush();
  if (/^[ \t]*\\/m.test(text)) {
    const spans = rawTokens.filter((t) => ['string', 'dollar', 'quoted', 'line_comment', 'block_comment'].includes(t.type));
    const lines = text.split('\n');
    let at = 0;
    for (const line of lines) {
      const start = at + (line.length - line.trimStart().length);
      if (/^\\/.test(line.slice(start - at)) && !spans.some((t) => start >= t.start && start < t.end)) {
        throw new Error('psql backslash commands cannot be formatted; the text was left alone.');
      }
      at += line.length + 1;
    }
  }
}

/// Formats `text` and returns it, or throws with a message when the text cannot be formatted.
export function formatSql(text) {
  if (/^\s*$/.test(text)) return text;
  const rawTokens = tokenize(text);
  refusedSpecial(text, rawTokens);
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
  const { block, open, flat } = groups(tokens);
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
  const prevOf = (k) => {
    for (let j = k - 1; j >= 0; j--) if (tokens[j].type !== 'space') return tokens[j];
    return null;
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const prev = prevOf(k);
    const lower = t.type === 'keyword' ? t.text : '';
    const s = t.text;

    if (afterSemi) {
      afterSemi = false;
      stack.length = 0;
      cases.length = 0;
      scope = { paren: 0, base: 0, body: 1, sub: false, list: false };
      lineIndent = 0;
      if ((blankBefore.get(t.start) ?? 0) >= 1) lines.push('');
    }
    if (t.type === 'line_comment') {
      if (canBreak(prev, t)) {
        emit();
        lines.push(indentOf(lineIndent) + s);
      } else {
        cur.push(t);
        emit();
      }
      force = true;
      nextIndent = scope.list ? scope.base : scope.body;
      prevWord = '';
      continue;
    }
    if (t.type === 'block_comment' && s.includes('\n') && canBreak(prev, t)) {
      emit();
      const parts = s.split('\n');
      lines.push(indentOf(lineIndent) + parts[0]);
      for (let p = 1; p < parts.length; p++) lines.push(parts[p]);
      force = true;
      nextIndent = scope.list ? scope.base : scope.body;
      prevWord = '';
      continue;
    }
    if (force && canBreak(prev, t)) begin(nextIndent);
    else force = false;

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
    if (breakClause && cur.length && canBreak(prev, t)) {
      emit();
      lineIndent = scope.base;
      if (scope.paren === 0) scope.body = 1;
      if (scope.paren > 0 && SUBQUERY.has(lower) && !scope.sub) {
        stack.push({ scope, lineIndent });
        scope = { paren: scope.paren, base: lineIndent, body: lineIndent + 1, sub: true, list: false };
      }
    }
    if (lower === 'case') cases.push(lineIndent);
    if (cases.length && (lower === 'when' || lower === 'else') && cur.length && canBreak(prev, t)) {
      emit();
      lineIndent = cases[cases.length - 1] + 1;
    }
    if (cases.length && lower === 'end' && cur.length && canBreak(prev, t)) {
      emit();
      lineIndent = cases.pop();
    }
    // Two string constants on separate lines are one SQL literal; the line end is required.
    if (cur.length && t.gap && t.nl && literalToken(prev) && literalToken(t) && canBreak(prev, t)) {
      emit();
    }
    cur.push(t);
    if (s === ',' && flat.has(k)) { /* goes on in the same line */ }
    else if (s === ',') { force = true; nextIndent = scope.list ? scope.base : scope.body; }
    else if (breakClause && LIST_AFTER.has(lower)) { force = true; nextIndent = scope.body; }
    else if (cases.length && lower === 'case') { force = true; nextIndent = cases[cases.length - 1] + 1; }
    prevWord = lower || '';
  }
  emit();

  const result = lines.join('\n');
  if (!sameSql(text, result)) {
    throw new Error('The formatted text does not match the original; nothing was changed.');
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
