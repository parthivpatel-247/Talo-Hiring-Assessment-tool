/**
 * Data questions (notebook style): a Python question with data files. The candidate writes
 * pandas code against the files, splits it into cells with "# %%" lines, and Run shows
 * each cell's output, like a notebook. Everything runs in the browser (Pyodide with
 * pandas, public/pycheck/), never on the server. Staff run the candidate's notebook and
 * the reference answer side by side on the answer page. Marks come from AI grading and
 * staff, as for any Python question.
 *
 * The files are kept in question_bank.data_files as text, each one after a line
 * "=== name.csv":
 *
 *   === sales.csv
 *   region,month,revenue
 *   North,Jan,120
 *   === targets.csv
 *   region,target
 *   North,100
 *
 * The data is shown to candidates (it is part of the question), so it must never hold
 * the answer. pandas itself is about 9 MB more for the browser, loaded only on a data
 * question; scripts/fetch-pandas.mjs puts it in public/vendor/pyodide/ once.
 */
export const DATA_LIMITS = { maxFiles: 5, maxBytes: 200_000, maxName: 60 };
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}\.(csv|tsv|json|txt)$/;

export interface DataFile { name: string; text: string }

/** The files in the stored text, or [] (bad text gives [] too: it was checked when saved). */
export function parseDataFiles(text: string | null | undefined): DataFile[] {
  const r = readDataFiles(text ?? '');
  return r.ok ? r.files : [];
}

function readDataFiles(raw: string): { ok: true; files: DataFile[] } | { ok: false; error: string } {
  const text = raw.replace(/\r\n?/g, '\n');
  if (!text.trim()) return { ok: true, files: [] };
  const lines = text.split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!/^===\s/.test(lines[0] || '')) return { ok: false, error: 'Start with a line "=== name.csv", then the file\'s contents.' };
  const files: DataFile[] = [];
  for (const line of lines) {
    const m = /^===\s+(\S+)\s*$/.exec(line);
    if (!m && /^===(\s|$)/.test(line)) return { ok: false, error: `"${line.slice(0, 80)}": write one file name after ===, with no spaces.` };
    if (m) {
      if (!NAME_RE.test(m[1])) return { ok: false, error: `"${m[1].slice(0, 80)}" is not a usable file name: letters, digits, dots, - and _, ending in .csv, .tsv, .json or .txt.` };
      if (files.some((f) => f.name === m[1])) return { ok: false, error: `${m[1]} is there twice.` };
      files.push({ name: m[1], text: '' });
    } else files[files.length - 1].text += `${line}\n`;
  }
  for (const f of files) {
    f.text = f.text.replace(/\n+$/, '\n');
    if (!f.text.trim()) return { ok: false, error: `${f.name} is empty.` };
  }
  if (files.length > DATA_LIMITS.maxFiles) return { ok: false, error: `At most ${DATA_LIMITS.maxFiles} files.` };
  return { ok: true, files };
}

/** For the question editor: the cleaned text to store (null = not a data question), or an error. */
export function cleanDataFiles(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v == null) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false, error: 'Data files must be text.' };
  if (new TextEncoder().encode(v).length > DATA_LIMITS.maxBytes) return { ok: false, error: `Data files must be under ${DATA_LIMITS.maxBytes / 1000} KB in all: keep the sample small.` };
  const r = readDataFiles(v);
  if (!r.ok) return r;
  if (!r.files.length) return { ok: true, value: null };
  return { ok: true, value: r.files.map((f) => `=== ${f.name}\n${f.text}`).join('').trimEnd() };
}
