# Talo Python check: runs a candidate's answer and the question's reference answer on the
# same test inputs and compares the results. Runs in the reviewer's browser (Pyodide, in a
# Web Worker with no network; public/pycheck/worker.js). The result is a hint for the
# reviewer, not a mark.
import ast
import builtins
import contextlib
import copy
import io
import json
import math
import sys
import traceback

_MAX_OUT = 4000
_MAX_REPR = 300


class _Cap(io.StringIO):
    """Captures print() output, up to a limit."""

    def write(self, s):
        room = _MAX_OUT - self.tell()
        if room > 0:
            super().write(s[:room])
        return len(s)


def _no_input(*_a, **_k):
    raise EOFError("input() isn't available in the check: it calls the function with the test inputs")


def _short(v, n=_MAX_REPR):
    try:
        s = repr(v)
    except Exception as e:  # a candidate's object with a broken __repr__
        s = "<can't show: %s>" % e
    return s if len(s) <= n else s[:n] + "…"


def _err(e, label):
    """The last line of the traceback, with the line in the candidate's code if there is one."""
    line = None
    for fr in traceback.extract_tb(e.__traceback__):
        if fr.filename == label:
            line = fr.lineno
    msg = "%s: %s" % (type(e).__name__, e) if str(e) else type(e).__name__
    if isinstance(e, SyntaxError) and e.lineno:
        line = e.lineno
    return msg + (" (line %d)" % line if line else "")


def _entry_points(tree):
    """Top-level functions that no other top-level function calls (the "main" one is
    usually among them), else every top-level function; methods of classes as a last resort."""
    defs = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    if defs:
        called = set()
        for d in defs:
            for n in ast.walk(d):
                if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id != d.name:
                    called.add(n.func.id)
        top = [d.name for d in defs if d.name not in called]
        return [("fn", name) for name in (top or [d.name for d in defs])]
    out = []
    for c in tree.body:
        if isinstance(c, ast.ClassDef):
            for m in c.body:
                if isinstance(m, ast.FunctionDef) and not m.name.startswith("_"):
                    out.append(("method", "%s.%s" % (c.name, m.name)))
    return out


def _load(src, label, as_main=False):
    """Run the code once (to define its functions). Returns (namespace, tree, output, error)."""
    out = _Cap()
    try:
        tree = ast.parse(src, label)
    except SyntaxError as e:
        return None, None, "", _err(e, label)
    # "Run" runs the code as a script (its if __name__ == "__main__": block too);
    # tests load it as a module, so a demo in that block doesn't run.
    ns = {"__name__": "__main__" if as_main else "__talo__", "__builtins__": builtins}
    err = None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        try:
            exec(compile(tree, label, "exec"), ns)
        except BaseException as e:  # noqa: BLE001 — SystemExit/KeyboardInterrupt from a candidate too
            err = _err(e, label)
    return ns, tree, out.getvalue(), err


def _callable(ns, kind, name):
    if kind == "fn":
        f = ns.get(name)
        return f if callable(f) else None
    cls, meth = name.split(".", 1)
    try:
        return getattr(ns[cls](), meth)
    except Exception:  # noqa: BLE001
        return None


def _call(f, args, label):
    out = _Cap()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        try:
            return {"value": f(*copy.deepcopy(args)), "out": out.getvalue()}
        except BaseException as e:  # noqa: BLE001
            return {"error": _err(e, label), "out": out.getvalue()}


def _same(a, b):
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-9)
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    try:
        return bool(a == b)
    except Exception:  # noqa: BLE001
        return False


def _same_items(a, b):
    """Same items in a different order (some questions allow any order)."""
    if not (isinstance(a, (list, tuple)) and isinstance(b, (list, tuple))) or len(a) != len(b):
        return False
    try:
        return _same(sorted(a, key=repr), sorted(b, key=repr))
    except Exception:  # noqa: BLE001
        return False


def _args(src):
    # The arguments of one call, as written: "[1, 2], 3" -> ([1, 2], 3).
    return eval("(" + src + ",)", {"__builtins__": builtins})  # noqa: S307 — the admin's own test text


def _value(src):
    return eval(src, {"__builtins__": builtins})  # noqa: S307 — the admin's own test text


def _jsonable(v, depth=0):
    # A Python value as plain JSON data, for the JavaScript hidden tests: tuples and sets
    # become lists (sets sorted), dict keys become strings; anything else is refused.
    if depth > 20:
        raise ValueError("nested too deep")
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            raise ValueError("not a finite number")
        return v
    if isinstance(v, (list, tuple)):
        return [_jsonable(x, depth + 1) for x in v]
    if isinstance(v, (set, frozenset)):
        return [_jsonable(x, depth + 1) for x in sorted(v, key=repr)]
    if isinstance(v, dict):
        return {str(k): _jsonable(x, depth + 1) for k, x in v.items()}
    raise ValueError("a %s can't be compared with JavaScript" % type(v).__name__)


_BUILTIN_NAMES = {"list", "dict", "set", "str", "int", "float", "sum", "max", "min", "input", "id", "type", "len", "map", "filter",
                  "sorted", "range", "object", "bool", "tuple", "abs", "all", "any", "iter", "next", "open", "print", "format", "hash", "zip"}


def _quality(src, tree):
    # A rough code quality score (0-5) with notes, like the "code quality" of hiring tools:
    # bug risks, complexity, clarity and style found by reading the code (never running it).
    notes = []

    def note(cat, node, msg):
        notes.append({"cat": cat, "line": getattr(node, "lineno", None), "msg": msg})

    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            note("bug risk", node, "bare except: hides every error, even typos")
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for d in node.args.defaults + node.args.kw_defaults:
                if isinstance(d, (ast.List, ast.Dict, ast.Set)):
                    note("bug risk", d, "mutable default argument in %s(): it is shared between calls" % node.name)
            for a in node.args.args + node.args.kwonlyargs:
                if a.arg in _BUILTIN_NAMES:
                    note("bug risk", a, "argument '%s' hides the built-in %s()" % (a.arg, a.arg))
            branches = 1
            for n in ast.walk(node):
                if isinstance(n, (ast.If, ast.For, ast.While, ast.IfExp, ast.ExceptHandler, ast.AsyncFor, ast.With)):
                    branches += 1
                elif isinstance(n, ast.BoolOp):
                    branches += len(n.values) - 1
                elif isinstance(n, ast.comprehension):
                    branches += 1 + len(n.ifs)
            if branches > 10:
                note("complexity", node, "%s() has %d branches (over 10 is hard to follow)" % (node.name, branches))
            end = getattr(node, "end_lineno", node.lineno)
            if end - node.lineno + 1 > 50:
                note("complexity", node, "%s() is %d lines long" % (node.name, end - node.lineno + 1))
            stored, loaded = {}, set()
            for n in ast.walk(node):
                if isinstance(n, ast.Name):
                    if isinstance(n.ctx, ast.Store):
                        stored.setdefault(n.id, n)
                    else:
                        loaded.add(n.id)
            for name, n in stored.items():
                if name not in loaded and not name.startswith("_"):
                    note("clarity", n, "'%s' is set but never used" % name)
        elif isinstance(node, ast.Compare):
            for op, right in zip(node.ops, node.comparators):
                if isinstance(op, (ast.Eq, ast.NotEq)) and isinstance(right, ast.Constant) and right.value is None:
                    note("style", node, "compare with None using 'is' / 'is not'")
        elif isinstance(node, ast.Global):
            note("bug risk", node, "global variables make the function depend on outside state")
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id in _BUILTIN_NAMES:
                    note("bug risk", t, "'%s' hides the built-in %s()" % (t.id, t.id))

    def depth(n, d=0):
        deep = d
        for c in ast.iter_child_nodes(n):
            nd = d + 1 if isinstance(c, (ast.If, ast.For, ast.While, ast.With, ast.Try, ast.AsyncFor)) else d
            deep = max(deep, depth(c, nd))
        return deep
    if depth(tree) > 4:
        note("complexity", tree, "blocks nested more than 4 deep")
    imported = {}
    for n in ast.walk(tree):
        if isinstance(n, (ast.Import, ast.ImportFrom)):
            for a in n.names:
                imported[(a.asname or a.name).split(".")[0]] = n
    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | {n.value.id for n in ast.walk(tree) if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)}
    for name, n in imported.items():
        if name not in used and name != "*":
            note("clarity", n, "'%s' is imported but never used" % name)
    long_lines = [i + 1 for i, l in enumerate(src.splitlines()) if len(l) > 120]
    if long_lines:
        notes.append({"cat": "style", "line": long_lines[0], "msg": "%d line(s) over 120 characters" % len(long_lines)})

    weight = {"bug risk": 1.0, "complexity": 0.75, "clarity": 0.5, "style": 0.25}
    loss = sum(weight[n["cat"]] for n in notes)
    score = max(0.0, 5.0 - loss)
    return {"score": round(score * 2) / 2, "notes": notes[:12]}


def talo_run(payload_json):
    builtins.input = _no_input
    p = json.loads(payload_json)
    code, ref_src = p.get("code") or "", p.get("reference") or ""
    res = {"tests": [], "fn": None, "refFn": None}

    ns, tree, load_out, load_err = _load(code, "<answer>", bool(p.get("asMain")))
    res["loadOut"], res["loadError"] = load_out, load_err
    if tree is None:
        return json.dumps(res)
    if p.get("quality"):
        try:
            res["quality"] = _quality(code, tree)
        except Exception:  # noqa: BLE001 — the score is extra; never let it stop the tests
            pass

    ref_ns = ref_tree = None
    if ref_src.strip():
        ref_ns, ref_tree, _o, ref_err = _load(ref_src, "<reference>")
        res["refError"] = ref_err
    ref_eps = _entry_points(ref_tree) if ref_tree is not None else []
    eps = _entry_points(tree)

    # The candidate's function: the one named like the reference's, else their last entry point.
    target = None
    if ref_eps:
        res["refFn"] = ref_eps[-1][1]
        want = ref_eps[-1][1].split(".")[-1]
        target = next((e for e in eps if e[1].split(".")[-1] == want), None)
    if target is None and eps:
        target = eps[-1]
    tests = p.get("tests") or []

    if target is None:
        # A script, not a function: compare what it printed with the expected output.
        exp = (p.get("expectedOutput") or "").strip()
        res["script"] = True
        if exp and not load_err:
            res["scriptMatch"] = load_out.strip() == exp
        return json.dumps(res)

    res["fn"] = target[1]
    f = _callable(ns, *target)
    rf = _callable(ref_ns, *ref_eps[-1]) if ref_eps and ref_ns is not None else None
    if f is None:
        res["loadError"] = res["loadError"] or "Couldn't call %s" % target[1]
        return json.dumps(res)

    for t in tests:
        row = {"args": t.get("args", "")}
        try:
            args = _args(row["args"])
        except Exception as e:  # noqa: BLE001
            row.update(status="badtest", error="This test input isn't valid Python: %s" % _err(e, "<test>"))
            res["tests"].append(row)
            continue
        if p.get("json"):
            try:
                row["argsJson"] = json.dumps(_jsonable(list(args)))
            except Exception as e:  # noqa: BLE001
                row["jsonError"] = str(e)
        exp_known = False
        if t.get("expect") is not None:
            try:
                exp, exp_known = _value(t["expect"]), True
            except Exception as e:  # noqa: BLE001
                row.update(status="badtest", error="The expected value isn't valid Python: %s" % _err(e, "<test>"))
                res["tests"].append(row)
                continue
        elif rf is not None:
            r = _call(rf, args, "<reference>")
            if "error" in r:
                row["refError"] = r["error"]
            else:
                exp, exp_known = r["value"], True
        got = _call(f, args, "<answer>")
        row["out"] = got["out"]
        if exp_known:
            row["expected"] = _short(exp)
            if p.get("json") and "jsonError" not in row:
                try:
                    row["expectedJson"] = json.dumps(_jsonable(exp))
                except Exception as e:  # noqa: BLE001
                    row["jsonError"] = str(e)
        if "error" in got:
            row.update(status="error", error=got["error"])
        else:
            row["got"] = _short(got["value"])
            if not exp_known:
                row["status"] = "noexpected"
            elif _same(got["value"], exp):
                row["status"] = "pass"
            elif got["value"] is None and got["out"].strip() in (str(exp).strip(), repr(exp).strip()):
                row["status"] = "printed"  # printed the right answer instead of returning it
            elif _same_items(got["value"], exp):
                row["status"] = "order"
            else:
                row["status"] = "fail"
        res["tests"].append(row)
    return json.dumps(res)


# ---------- data questions (notebook style; src/lib/notebook.ts) ----------
_CELL_MARK = "# %%"
_MAX_CELLS = 30


def _cells(src):
    """Splits code at lines starting with "# %%" (the usual notebook-in-a-file mark)."""
    cells, cur, start = [], [], 1
    for n, line in enumerate((src or "").splitlines(), 1):
        if line.lstrip().startswith(_CELL_MARK) and cur:
            cells.append((start, "\n".join(cur)))
            cur, start = [], n
        cur.append(line)
    if cur:
        cells.append((start, "\n".join(cur)))
    return [c for c in cells if c[1].strip()][:_MAX_CELLS] or [(1, "")]


def _show(v):
    """What a notebook shows for a cell's last expression: tables as text, the rest as repr."""
    to_string = getattr(v, "to_string", None)
    if callable(to_string) and type(v).__name__ in ("DataFrame", "Series"):
        try:
            return to_string(max_rows=30, max_cols=12)[:_MAX_OUT]
        except Exception:  # noqa: BLE001
            pass
    return _short(v, _MAX_OUT)


def _run_cells(src, label, files):
    import os
    import tempfile

    work = tempfile.mkdtemp()
    for f in files or []:
        name = os.path.basename(str(f.get("name") or ""))
        if name:
            with open(os.path.join(work, name), "w", encoding="utf-8") as fh:
                fh.write(str(f.get("text") or ""))
    os.chdir(work)  # pd.read_csv("sales.csv") finds the question's files
    ns = {"__name__": "__main__", "__builtins__": builtins}
    out_cells = []
    for start, cell in _cells(src):
        row = {"out": "", "show": None}
        cap = _Cap()
        try:
            # Padded with blank lines, so errors give the line in the whole answer.
            tree = ast.parse("\n" * (start - 1) + cell, label)
        except SyntaxError as e:
            row["error"] = _err(e, label)
            out_cells.append(row)
            break
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(cap), contextlib.redirect_stderr(cap):
            try:
                exec(compile(tree, label, "exec"), ns)
                if last is not None:
                    v = eval(compile(ast.Expression(last.value), label, "eval"), ns)
                    if v is not None:
                        row["show"] = _show(v)
            except BaseException as e:  # noqa: BLE001
                row["error"] = _err(e, label)
        row["out"] = cap.getvalue()
        out_cells.append(row)
        if "error" in row:
            break
    return out_cells


def _final(cells):
    """The notebook's answer, for comparing: the last cell's output and value."""
    if not cells or "error" in cells[-1]:
        return None
    c = cells[-1]
    return "\n".join(x.strip() for x in (c["out"], c["show"] or "") if x and x.strip())


def talo_notebook(payload_json):
    builtins.input = _no_input
    p = json.loads(payload_json)
    files = p.get("files") or []
    res = {"cells": _run_cells(p.get("code") or "", "<answer>", files)}
    ref = p.get("reference") or ""
    if ref.strip():
        ref_cells = _run_cells(ref, "<reference>", files)
        res["refCells"] = ref_cells
        a, b = _final(res["cells"]), _final(ref_cells)
        if a is not None and b is not None:
            res["finalMatch"] = " ".join(a.split()) == " ".join(b.split())
    return json.dumps(res)
