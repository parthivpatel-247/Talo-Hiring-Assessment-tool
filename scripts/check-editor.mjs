// Checks the code editor's highlighter (public/editor/code-editor.js): escaping first
// (a candidate's code is shown to staff), then the tokens. Part of `npm test`.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ctx = { window: {}, document: {}, requestAnimationFrame: () => 0 };
vm.runInNewContext(readFileSync(new URL('../public/editor/code-editor.js', import.meta.url), 'utf8'), ctx);
const { highlight } = ctx.window.TaloCodeEditor;
const strip = (h) => h.replace(/<span class="tk-\w">|<\/span>/g, '');

// Nothing from the code becomes markup, in any mode.
for (const lang of ['python', 'sql', null]) {
  const h = highlight('x = "<img src=x onerror=alert(1)>" # </span><script>', lang);
  assert.ok(!/<img|<script|<\/span><script/.test(h.replace(/<span class="tk-\w">|<\/span>/g, '')), `escaped (${lang})`);
  assert.equal(strip(h).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), 'x = "<img src=x onerror=alert(1)>" # </span><script>');
}
// Python tokens.
let h = highlight('def solve(nums):\n    # sum it\n    return sum(nums) + 1.5  # done\ns = """a\nb"""\n@cache', 'python');
assert.match(h, /<span class="tk-k">def<\/span> <span class="tk-f">solve<\/span>/);
assert.match(h, /<span class="tk-c"># sum it<\/span>/);
assert.match(h, /<span class="tk-b">sum<\/span>/);
assert.match(h, /<span class="tk-n">1.5<\/span>/);
assert.match(h, /<span class="tk-s">"""a\nb"""<\/span>/);
assert.match(h, /<span class="tk-d">@cache<\/span>/);
assert.equal(strip(highlight("s = 'it''s'\nx = 'open", 'python')).length > 0, true); // unterminated strings don't throw
// SQL tokens, any case.
h = highlight("select Name, COUNT(*) from t -- note\nWHERE a = 'x' /* c */", 'sql');
assert.match(h, /<span class="tk-k">select<\/span>/);
assert.match(h, /<span class="tk-b">COUNT<\/span>/);
assert.match(h, /<span class="tk-c">-- note<\/span>/);
assert.match(h, /<span class="tk-s">'x'<\/span>/);
assert.match(h, /<span class="tk-c">\/\* c \*\/<\/span>/);
assert.ok(!/tk-b">count/.test(highlight('count = 1', 'sql'))); // a column called count isn't a function
console.log('Code editor highlighter OK.');
