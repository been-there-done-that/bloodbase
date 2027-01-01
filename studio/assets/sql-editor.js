// The editor: a textarea with our own colouring behind it and line numbers beside it.
import { el } from './ui.js';
import { tokenize } from './sql-lex.js';

/// Above this many characters the text is shown without colours, to keep typing quick.
const COLOUR_LIMIT = 100000;
let nextId = 0;

export function createEditor({ onChange, onRun, onFormat } = {}) {
  const hintId = `sql-hint-${++nextId}`;
  const input = el('textarea', {
    class: 'sqe-input', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', wrap: 'off',
    'aria-label': 'SQL query', 'aria-describedby': hintId, placeholder: 'Write SQL here, then press Ctrl+Enter to run it'
  });
  const paint = el('pre', { class: 'sqe-paint', 'aria-hidden': 'true' });
  const gutter = el('div', { class: 'sqe-gutter', 'aria-hidden': 'true' });
  const hint = el('span', { class: 'sr-only', id: hintId, text: 'Tab indents. Press Escape, then Tab, to leave the editor.' });
  const element = el('div', { class: 'sqe' }, gutter, el('div', { class: 'sqe-area' }, paint, input), hint);
  let marked = null; // { from, to } lines, 1-based
  let leave = false;
  let frame = 0;

  function render() {
    frame = 0;
    const text = input.value;
    const lines = text.split('\n');
    const frag = document.createDocumentFragment();
    const tokens = text.length > COLOUR_LIMIT ? [{ type: 'plain', start: 0, end: text.length }] : tokenize(text);
    let row = el('div', { class: 'sqe-line' });
    let n = 1;
    const close = () => {
      if (!row.firstChild) row.textContent = ' ';
      if (marked && n >= marked.from && n <= marked.to) row.classList.add('bad');
      frag.append(row);
    };
    for (const t of tokens) {
      const parts = text.slice(t.start, t.end).split('\n');
      parts.forEach((part, i) => {
        if (i > 0) { close(); n++; row = el('div', { class: 'sqe-line' }); }
        if (part) row.append(t.type === 'space' || t.type === 'plain' ? document.createTextNode(part) : el('span', { class: `t-${t.type}`, text: part }));
      });
    }
    close();
    paint.replaceChildren(frag);
    const numbers = document.createDocumentFragment();
    for (let i = 1; i <= lines.length; i++) numbers.append(el('div', { class: marked && i >= marked.from && i <= marked.to ? 'sqe-no bad' : 'sqe-no', text: String(i) }));
    gutter.replaceChildren(numbers);
    scroll();
  }
  const later = () => { if (!frame) frame = requestAnimationFrame(render); };
  function scroll() {
    paint.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
    gutter.scrollTop = input.scrollTop;
  }

  // Edits go through the browser's own editing commands so that undo keeps working.
  function replace(from, to, text) {
    input.setSelectionRange(from, to);
    const done = text ? document.execCommand('insertText', false, text) : document.execCommand('delete');
    if (!done) { input.setRangeText(text, from, to, 'end'); input.dispatchEvent(new Event('input')); }
  }

  /// Where a caret in `before` lands in `after`, counted in tokens so formatting does not
  /// send the cursor to the end of the query.
  function caretAt(before, after, at) {
    const countOf = (text, stop) => {
      let n = 0;
      for (const t of tokenize(text)) {
        if (t.type === 'space') continue;
        if (t.start >= stop) break;
        n++;
      }
      return n;
    };
    const wanted = countOf(before, at);
    let seen = 0;
    let pos = 0;
    for (const t of tokenize(after)) {
      if (t.type === 'space') continue;
      if (seen >= wanted) break;
      seen++;
      pos = t.end;
    }
    return Math.min(pos, after.length);
  }

  /// Replace the whole query as one native edit, so a single Ctrl+Z restores the old text.
  function replaceAll(text) {
    const before = input.value;
    const caret = caretAt(before, text, input.selectionStart);
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.focus();
    input.setSelectionRange(0, before.length);
    const done = text ? document.execCommand('insertText', false, text) : document.execCommand('delete');
    if (!done) { input.setRangeText(text, 0, before.length, 'end'); input.dispatchEvent(new Event('input')); }
    const pos = Math.min(caret, text.length);
    input.setSelectionRange(pos, start !== end ? Math.min(pos + (end - start), text.length) : pos);
  }

  function indent(back) {
    const { selectionStart: a, selectionEnd: b, value } = input;
    if (a === b && !back) { replace(a, b, '  '); return; }
    const from = value.lastIndexOf('\n', a - 1) + 1;
    const end = b > a && value[b - 1] === '\n' ? b - 1 : b;
    const nl = value.indexOf('\n', end);
    const to = nl < 0 ? value.length : nl;
    const block = value.slice(from, to);
    const next = block.split('\n').map((l) => back ? l.replace(/^ {1,2}|^\t/, '') : `  ${l}`).join('\n');
    if (next === block) return;
    replace(from, to, next);
    if (a === b) { const p = Math.max(from, a - (block.length - next.length)); input.setSelectionRange(p, p); }
    else input.setSelectionRange(from, from + next.length);
  }

  input.addEventListener('input', () => { marked = null; later(); onChange?.(input.value); });
  input.addEventListener('scroll', scroll, { passive: true });
  input.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); onRun?.(); return; }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); onFormat?.(); return; }
    if (e.key === 'Escape') { leave = true; return; }
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (leave) { leave = false; return; }
      e.preventDefault();
      indent(e.shiftKey);
      return;
    }
    if (e.key !== 'Shift') leave = false;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      const line = input.value.slice(input.value.lastIndexOf('\n', input.selectionStart - 1) + 1, input.selectionStart);
      const lead = line.match(/^[ \t]*/)[0];
      if (lead) { e.preventDefault(); replace(input.selectionStart, input.selectionEnd, `\n${lead}`); }
    }
  });

  return {
    element,
    input,
    get value() { return input.value; },
    set value(text) { input.value = text; marked = null; input.scrollTop = 0; input.scrollLeft = 0; render(); },
    /// The selected text and where it starts, or all of it.
    target() {
      const { selectionStart: a, selectionEnd: b, value } = input;
      return value.slice(a, b).trim() ? { text: value.slice(a, b), offset: a } : { text: value, offset: 0 };
    },
    /// Mark the lines that hold the characters `from` to `to`, and show the first.
    mark(from, to) {
      const line = (at) => input.value.slice(0, at).split('\n').length;
      marked = { from: line(from), to: line(Math.max(from, to)) };
      render();
      const height = paint.firstChild?.getBoundingClientRect().height || 20;
      const top = (marked.from - 1) * height;
      if (top < input.scrollTop || top > input.scrollTop + input.clientHeight - height) input.scrollTop = Math.max(0, top - height);
      return marked;
    },
    replaceAll,
    focus() { input.focus(); }
  };
}
