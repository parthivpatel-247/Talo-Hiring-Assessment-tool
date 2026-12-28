/* Talo code editor: turns the answer <textarea> into a small code editor for SQL,
   Python and DSA answers (DSA in any of DSA_LANGS, picked by the candidate). The textarea stays the real input (autosave, word limit, copy/paste
   rules and screen readers all keep working on it); a highlighted copy is drawn behind
   it, with line numbers beside it.

   window.TaloCodeEditor.attach(textarea)       once
   window.TaloCodeEditor.setLang(textarea, 'python' | 'sql' | null)   per question (null = plain text)
   window.TaloCodeEditor.highlight(text, lang)  → HTML (also used by the admin's answer view)

   Keys in code mode: Tab / Shift+Tab indent and dedent (also a selection), Enter keeps
   the indent (one more after ":" in Python), Backspace in leading spaces removes one
   level, ( [ { " ' close themselves, Ctrl+/ or Cmd+/ comments lines. Esc then Tab moves
   on to the next button (keyboard users). Undo (Ctrl+Z) works for all of it. */
(function () {
  'use strict';
  const IND = '    ';
  const esc = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));

  // ---- Highlighting (a small tokenizer: enough to read code, not a parser) ----
  const PY_KW = new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case'.split(' '));
  const PY_BI = new Set('abs all any bin bool dict divmod enumerate filter float format frozenset getattr hasattr hash input int isinstance len list map max min next object open ord chr pow print range repr reversed round set slice sorted str sum super tuple type zip self cls Counter defaultdict deque heapq collections math itertools'.split(' '));
  const SQL_KW = new Set(('select from where and or not in is null as join inner left right full outer cross on group by order having limit offset distinct union all ' +
    'insert into values update set delete create table view index drop alter add primary key foreign references with case when then else end ' +
    'asc desc between like ilike exists any over partition rows range unbounded preceding following current row using natural true false interval cast fetch first next only top').split(' '));
  const SQL_FN = new Set('count sum avg min max coalesce nullif round floor ceil abs length lower upper trim substring substr concat date extract now row_number rank dense_rank lag lead ntile first_value last_value datediff dateadd date_trunc strftime ifnull isnull'.split(' '));

  const PY_RE = /(#[^\n]*)|([rbfuRBFU]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?))|(@[A-Za-z_][\w.]*)|(\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?j?\b|\b0[xob][\da-fA-F_]+\b)|([A-Za-z_]\w*)/g;
  const SQL_RE = /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:''|[^'])*'?)|("(?:[^"])*"?|`[^`]*`?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][\w$]*)/g;

  // Other languages (DSA answers can be in any of them): C-like languages share one
  // tokenizer with their own keywords; Ruby has # comments and :symbols.
  const words = (s) => new Set(s.split(' '));
  const JS_KW = 'async await break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while with yield get set';
  const C_KW = 'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false NULL';
  const LANGS = {
    python: { label: 'Python', comment: '# ' },
    sql: { label: 'SQL', comment: '-- ' },
    java: { label: 'Java', comment: '// ', kw: words('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws transient try void volatile while var record true false null String List ArrayList Map HashMap Set HashSet'), at: true },
    cpp: { label: 'C++', comment: '// ', kw: words(C_KW + ' alignas class constexpr delete explicit friend namespace new noexcept nullptr operator private protected public template this throw try catch typename using virtual std string vector map unordered_map set unordered_set pair queue stack priority_queue cout cin endl auto'), pre: true },
    c: { label: 'C', comment: '// ', kw: words(C_KW + ' printf scanf malloc calloc free size_t'), pre: true },
    javascript: { label: 'JavaScript', comment: '// ', kw: words(JS_KW), bt: true },
    typescript: { label: 'TypeScript', comment: '// ', kw: words(JS_KW + ' any boolean declare enum implements interface keyof namespace never number private protected public readonly string type unknown as'), bt: true, at: true },
    csharp: { label: 'C#', comment: '// ', kw: words('abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while async await List Dictionary Console'), pre: true },
    go: { label: 'Go', comment: '// ', kw: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil int int64 string bool byte rune float64 error make len cap append fmt'), bt: true },
    kotlin: { label: 'Kotlin', comment: '// ', kw: words('as break class continue do else false for fun if in interface is null object package return super this throw true try typealias val var when while by catch constructor finally import init override private protected public internal open data companion lateinit List MutableList Int String'), at: true },
    ruby: { label: 'Ruby', comment: '# ', kw: words('alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield puts print require attr_accessor') },
    text: { label: 'Plain text', comment: '' },
  };
  const NUM = String.raw`\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?[fFlLuUdDmM]*\b|\b0[xXbB][\da-fA-F_]+\b`;
  const reCache = {};
  function genericRe(id, L) {
    if (reCache[id]) return reCache[id];
    const comment = id === 'ruby' ? String.raw`#[^\n]*` : String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)` + (L.pre ? String.raw`|^[ \t]*#[^\n]*` : '');
    const str = String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?` + (L.bt ? '|`[^`]*`?' : '');
    const mark = L.at ? String.raw`@[A-Za-z_][\w.]*` : id === 'ruby' ? String.raw`:[A-Za-z_]\w*` : '(?!x)x';
    return (reCache[id] = new RegExp(`(${comment})|(${str})|(${mark})|(${NUM})|([A-Za-z_$][\\w$]*)`, 'gm'));
  }
  function highlightGeneric(src, id, L) {
    const re = genericRe(id, L);
    re.lastIndex = 0;
    let out = '', last = 0, m;
    while ((m = re.exec(src))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      out += esc(src.slice(last, m.index));
      const t = m[0];
      let cls = m[1] ? (L.pre && /^\s*#/.test(t) ? 'd' : 'c') : m[2] ? 's' : m[3] ? 'd' : m[4] ? 'n' : null;
      if (m[5]) {
        if (L.kw.has(t)) cls = 'k';
        else if (/^\s*\(/.test(src.slice(re.lastIndex, re.lastIndex + 3))) cls = 'f';
        else if (/^[A-Z][a-z]/.test(t)) cls = 'b'; // a type or class name
      }
      out += cls ? `<span class="tk-${cls}">${esc(t)}</span>` : esc(t);
      last = re.lastIndex;
    }
    return out + esc(src.slice(last));
  }

  function highlight(text, lang) {
    const src = String(text || '');
    const L = LANGS[lang];
    if (L && L.kw) return highlightGeneric(src, lang, L);
    if (lang !== 'python' && lang !== 'sql') return esc(src);
    const re = lang === 'python' ? PY_RE : SQL_RE;
    re.lastIndex = 0;
    let out = '', last = 0, m, prevWord = '';
    while ((m = re.exec(src))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      out += esc(src.slice(last, m.index));
      const t = m[0];
      let cls = null;
      if (lang === 'python') {
        if (m[1]) cls = 'c'; else if (m[2]) cls = 's'; else if (m[3]) cls = 'd'; else if (m[4]) cls = 'n';
        else if (m[5]) {
          cls = PY_KW.has(t) ? 'k' : (prevWord === 'def' || prevWord === 'class') ? 'f' : PY_BI.has(t) ? 'b' : null;
          prevWord = t;
        }
      } else {
        if (m[1]) cls = 'c'; else if (m[2]) cls = 's'; else if (m[3]) cls = 'i'; else if (m[4]) cls = 'n';
        else if (m[5]) { const l = t.toLowerCase(); cls = SQL_KW.has(l) ? 'k' : SQL_FN.has(l) && src[re.lastIndex] === '(' ? 'b' : null; }
      }
      out += cls ? `<span class="tk-${cls}">${esc(t)}</span>` : esc(t);
      last = re.lastIndex;
    }
    return out + esc(src.slice(last));
  }

  // ---- Editing helpers: execCommand keeps the browser's undo history ----
  function replaceRange(ta, start, end, text, selStart, selEnd) {
    ta.focus();
    ta.setSelectionRange(start, end);
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
    if (!ok) {
      ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const a = selStart != null ? selStart : start + text.length;
    ta.setSelectionRange(a, selEnd != null ? selEnd : a);
  }
  const lineStartOf = (v, i) => v.lastIndexOf('\n', i - 1) + 1;

  function indentLines(ta, dedent) {
    const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
    const from = lineStartOf(v, s);
    const toEnd = e > s && v[e - 1] === '\n' ? e - 1 : e;
    let to = v.indexOf('\n', toEnd); if (to < 0) to = v.length;
    const lines = v.slice(from, to).split('\n');
    let firstDelta = 0, total = 0;
    const next = lines.map((l, i) => {
      if (!dedent) { if (i === 0) firstDelta = IND.length; total += IND.length; return IND + l; }
      const n = (l.match(/^ {1,4}|^\t/) || [''])[0].length;
      if (i === 0) firstDelta = -n; total -= n; return l.slice(n);
    }).join('\n');
    if (next === v.slice(from, to)) return;
    const ns = Math.max(from, s + firstDelta);
    replaceRange(ta, from, to, next, e > s ? from : ns, e > s ? to + total : ns);
  }

  function toggleComment(ta, lang) {
    const mark = (LANGS[lang] || {}).comment;
    if (!mark) return;
    const bare = mark.trim();
    const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
    const from = lineStartOf(v, s);
    let to = v.indexOf('\n', e > s && v[e - 1] === '\n' ? e - 1 : e); if (to < 0) to = v.length;
    const lines = v.slice(from, to).split('\n');
    const all = lines.filter((l) => l.trim()).every((l) => l.trimStart().startsWith(bare));
    const next = lines.map((l) => {
      if (!l.trim()) return l;
      const ind = l.match(/^\s*/)[0];
      if (all) return ind + l.slice(ind.length).replace(new RegExp('^' + bare.replace(/[-]/g, '\\-') + ' ?'), '');
      return ind + mark + l.slice(ind.length);
    }).join('\n');
    replaceRange(ta, from, to, next, from, from + next.length);
  }

  const PAIRS = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'" };
  const CLOSERS = new Set([')', ']', '}', '"', "'"]);

  function onKey(ed, e) {
    const ta = ed.ta;
    if (!ed.lang || e.isComposing) return;
    if (e.key === 'Escape') { ed.tabOut = true; return; }
    if (e.key === 'Tab') {
      if (ed.tabOut || e.ctrlKey || e.altKey || e.metaKey) { ed.tabOut = false; return; } // let focus move on
      e.preventDefault();
      if (e.shiftKey || ta.selectionStart !== ta.selectionEnd) indentLines(ta, e.shiftKey);
      else replaceRange(ta, ta.selectionStart, ta.selectionEnd, IND);
      return;
    }
    ed.tabOut = false;
    const v = ta.value, s = ta.selectionStart, end = ta.selectionEnd;
    if ((e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); toggleComment(ta, ed.lang); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const line = v.slice(lineStartOf(v, s), s);
      let ind = (line.match(/^[ \t]*/) || [''])[0];
      const trimmed = line.replace(/\s+$/, '');
      if (ed.lang === 'python' && trimmed.endsWith(':')) ind += IND;
      else if (ed.lang !== 'python' && ed.lang !== 'text' && /[{[(]$/.test(trimmed) && PAIRS[trimmed.slice(-1)] !== v[s]) ind += IND;
      else if (ed.lang === 'ruby' && /^\s*(def|class|module|if|unless|while|until|for|case|begin)\b|\bdo(\s*\|[^|]*\|)?$/.test(trimmed)) ind += IND;
      if (/[([{]$/.test(trimmed) && PAIRS[trimmed.slice(-1)] === v[s]) {
        // Between a pair: open an indented line, with the closer on its own line.
        const inner = ind + IND;
        replaceRange(ta, s, end, '\n' + inner + '\n' + ind, s + 1 + inner.length);
        return;
      }
      replaceRange(ta, s, end, '\n' + ind);
      return;
    }
    if (e.key === 'Backspace' && s === end && s > 0) {
      const ls = lineStartOf(v, s), before = v.slice(ls, s);
      if (before && /^ +$/.test(before)) {
        e.preventDefault();
        const n = before.length % 4 || 4;
        replaceRange(ta, s - n, s, '');
        return;
      }
      if (PAIRS[v[s - 1]] && PAIRS[v[s - 1]] === v[s]) { e.preventDefault(); replaceRange(ta, s - 1, s + 1, ''); return; }
      return;
    }
    if (e.key.length !== 1) return;
    if (CLOSERS.has(e.key) && s === end && v[s] === e.key && (e.key !== '"' && e.key !== "'" || ed.autoClosed > 0)) {
      e.preventDefault(); ta.setSelectionRange(s + 1, s + 1); ed.autoClosed = Math.max(0, ed.autoClosed - 1); return;
    }
    if (PAIRS[e.key]) {
      const nextCh = v[s] || '';
      const quote = e.key === '"' || e.key === "'";
      if (quote && /[\w]/.test(v[s - 1] || '')) return; // don't, it's an apostrophe
      if (s !== end) { e.preventDefault(); replaceRange(ta, s, end, e.key + v.slice(s, end) + PAIRS[e.key], s + 1, end + 1); return; }
      if (nextCh === '' || /[\s)\]},:;]/.test(nextCh)) {
        e.preventDefault(); replaceRange(ta, s, end, e.key + PAIRS[e.key], s + 1); ed.autoClosed++; return;
      }
    }
  }

  function attach(ta) {
    if (ta._talo) return ta._talo;
    const wrap = document.createElement('div');
    wrap.className = 'ce-wrap';
    ta.parentNode.insertBefore(wrap, ta);
    const head = document.createElement('div');
    head.className = 'ce-head';
    head.innerHTML = '<span class="ce-lang"></span><select class="ce-pick" aria-label="Programming language" hidden></select><span class="ce-pos" aria-hidden="true"></span><span class="ce-help">Tab indents · Esc then Tab leaves the editor · Ctrl+/ comments</span>';
    const body = document.createElement('div'); body.className = 'ce-body';
    const gutter = document.createElement('div'); gutter.className = 'ce-gutter'; gutter.setAttribute('aria-hidden', 'true');
    const area = document.createElement('div'); area.className = 'ce-area';
    const pre = document.createElement('pre'); pre.className = 'ce-hl'; pre.setAttribute('aria-hidden', 'true');
    const code = document.createElement('code'); pre.appendChild(code);
    area.appendChild(pre); body.append(gutter, area); wrap.append(head, body);
    area.appendChild(ta);
    const ed = { ta, wrap, head, gutter, pre, code, lang: null, tabOut: false, autoClosed: 0, raf: 0, lines: 0 };
    ta._talo = ed;
    const paint = () => {
      ed.raf = 0;
      if (!ed.lang) return;
      // A trailing newline needs a character after it to take up a line in the <pre>.
      code.innerHTML = highlight(ta.value, ed.lang) + '\n ';
      const n = ta.value.split('\n').length;
      if (n !== ed.lines) { ed.lines = n; gutter.innerHTML = Array.from({ length: n }, (_, i) => `<span>${i + 1}</span>`).join(''); }
      sync();
    };
    const sync = () => {
      pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft;
      gutter.scrollTop = ta.scrollTop;
      const v = ta.value, p = ta.selectionStart;
      const ln = v.slice(0, p).split('\n');
      head.querySelector('.ce-pos').textContent = `Ln ${ln.length}, Col ${ln[ln.length - 1].length + 1}`;
    };
    ed.paint = () => { if (!ed.raf) ed.raf = requestAnimationFrame(paint); };
    ed.paintNow = paint;
    ta.addEventListener('input', ed.paint);
    ta.addEventListener('scroll', sync);
    ta.addEventListener('keyup', sync); ta.addEventListener('click', sync);
    ta.addEventListener('keydown', (e) => onKey(ed, e));
    ta.addEventListener('blur', () => { ed.tabOut = false; ed.autoClosed = 0; });
    return ed;
  }

  /** Code mode for one language, or plain text (null). Call after setting ta.value. */
  /** Code mode in one language, or plain text (null). opts.choices: the languages the
   *  candidate may pick from (a picker shows in the header); opts.onPick(lang) is called
   *  when they change it. Call after setting ta.value. */
  function setLang(ta, lang, opts) {
    const ed = attach(ta);
    ed.lang = LANGS[lang] ? lang : null;
    const pick = ed.head.querySelector('.ce-pick');
    const choices = (opts && opts.choices || []).filter((c) => LANGS[c]);
    pick.hidden = !(ed.lang && choices.length > 1);
    if (!pick.hidden) {
      pick.innerHTML = choices.map((c) => `<option value="${c}"${c === ed.lang ? ' selected' : ''}>${LANGS[c].label}</option>`).join('');
      pick.onchange = () => { const l = pick.value; setLang(ta, l, opts); if (opts.onPick) opts.onPick(l); ta.focus(); };
    } else pick.onchange = null;
    ed.head.querySelector('.ce-lang').hidden = !pick.hidden;
    ed.autoClosed = 0; ed.tabOut = false; ed.lines = 0;
    ed.wrap.classList.toggle('ce-on', !!ed.lang);
    ta.dataset.code = ed.lang ? 'on' : '';
    ta.setAttribute('wrap', ed.lang ? 'off' : 'soft');
    ta.setAttribute('autocapitalize', 'off'); ta.setAttribute('autocomplete', 'off'); ta.setAttribute('autocorrect', 'off');
    ed.head.querySelector('.ce-lang').textContent = ed.lang ? LANGS[ed.lang].label : '';
    if (ed.lang) ed.paintNow(); else { ed.code.innerHTML = ''; ed.gutter.innerHTML = ''; }
  }

  /** Languages a DSA answer can be written in, and which of them can run in the browser. */
  const DSA_LANGS = ['python', 'java', 'cpp', 'c', 'javascript', 'typescript', 'csharp', 'go', 'kotlin', 'ruby', 'text'];
  const RUNNABLE = new Set(['python', 'javascript', 'sql']);
  const label = (l) => (LANGS[l] ? LANGS[l].label : l);
  window.TaloCodeEditor = { attach, setLang, highlight, DSA_LANGS, RUNNABLE, label };
})();
