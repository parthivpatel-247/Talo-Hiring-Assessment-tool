# Writing questions for Talo

How to write each question type so candidates read it the same way and the checks
work. Question bank → Add a question, Bulk import (JSON), or **Draft questions with AI**
(drafts wait for a manager to approve them).

## Every question

- **One task, plain language.** Say what to write and what a complete answer includes.
- **The model answer** (staff only) is one correct answer. The AI grader compares with it
  and the rubric; it never reaches a candidate.
- **Difficulty and topic tags** feed the paper rules (a balanced paper per candidate).
- **Every candidate** pins a question; the rest are drawn at random, least-used first.

## SQL

- Name the tables and columns in the question: `Table orders(id, customer_id, amount)`.
- **Sample data** (shown to candidates; AI builds it on save, edit if needed): Markdown
  tables, each under its table name:

  ```
  orders
  | id | customer_id | amount |
  |----|-------------|--------|
  | 1  | 7           | 250    |
  ```
- **Model answer:** standard SQL that also runs on SQLite (the check runs SQLite).
- **Hidden datasets** (staff only): more versions of the tables, separated by a line
  `===`. Add the cases a query gets wrong: empty tables, ties, NULLs, duplicates.
- **Questions that change data:** ask for an `INSERT`, `UPDATE` or `DELETE`, and write the
  model answer as those statements. The check compares the tables afterwards.
- Ordering counts only when the model answer has `ORDER BY`.

## Python

- Ask for one function and name it: `def dedupe(items):`.
- **Test inputs** (staff only): one call's arguments per line, as Python literals:
  `[1, 2, 2, 3]` or `'a b  c', 2`. Add `-> value` to give the expected value yourself;
  otherwise the model answer's result is the expected one.
- **Examples candidates can run** (shown): `args -> expected`, one per line, easy cases.

## Data analysis (pandas, notebook style)

A Python question with **Data files** (Question bank → View → Data files) becomes a data
question:

- Candidates see the files (the first lines of each) and get **Run the notebook**. Their
  code runs in their browser with pandas, with the files in the current folder:
  `pd.read_csv("sales.csv")`. They start a new cell with a line `# %%`; each cell shows
  what it prints and the value of its last line, as in Jupyter.
- Write the files after a line `=== name.csv` each (`.csv`, `.tsv`, `.json` or `.txt`),
  up to 5 files and 200 KB in all. Keep them small: 20–200 rows is plenty.
- Write the reference answer as a notebook too, ending with the answer (a printed line,
  or a value on the last line). On the answer page, **Run the notebook (with the
  reference)** runs both and says whether the last outputs match. Marks still come from
  AI grading and from you.
- The data is shown to candidates: never put the answer in it.
- Once only, before the first data question: `node scripts/fetch-pandas.mjs`, then commit
  `public/vendor/pyodide/*.whl` and deploy. pandas adds about 9 MB to the browser's first
  load of Python, on data questions only.

Example: *"sales.csv has one row per order. Print the region with the highest total
revenue, and its total."* Reference:

```python
import pandas as pd
df = pd.read_csv("sales.csv")
# %%
totals = df.groupby("region")["revenue"].sum()
print(totals.idxmax(), totals.max())
```

## DSA (any language)

- Describe the input and output precisely, with one small example.
- Candidates choose the language. Python and JavaScript answers use the **test inputs**
  above (a function). For every other language, add **program tests**: the candidate
  writes a whole program that reads the input and prints the answer.

  ```
  3
  1 2 3
  ---
  6
  ===
  1
  9
  ---
  9
  ```
  Each test is the input, a line `---`, the expected output; `===` between tests. Up to
  3 examples (shown) and 8 hidden tests. Needs the code-running server
  (`docs/CODE-RUNNER.md`). Say in the question that the program reads the input and
  prints the result.
- **Marking checkpoints** (AI makes them) let the grader give partial marks.

## Scenario

- A short, realistic situation from support work, and a clear ask ("How would you
  investigate, and what would you tell the customer?").
- The model answer lists the steps and points a strong answer covers; the rubric says
  what earns partial marks.

## Multiple choice

- 2 to 6 options, exactly one correct; plausible wrong options; no "all of the above".
- Marked instantly; Part 1 only.

## Writers

- Part 1: short rewriting and editing tasks; Part 2: a longer piece (open book).
- Set the word limit per question; a model answer and guidance help the grader.

## Bulk import (JSON)

```json
{"questions": [
  {"category": "sql", "prompt": "…", "referenceAnswer": "…", "marks": 3, "difficulty": "medium", "tags": ["joins"]},
  {"category": "mcq", "prompt": "…", "options": ["A", "B", "C", "D"], "correct": 1}
]}
```

Writers: `{"questions":[{"part":1,"prompt":"…","marks":5,"wordLimit":150}]}`. Questions
already in the bank are skipped.

## Before a drive

Question insights (Question bank) flags questions that were too easy, too hard or didn't
separate strong from weak candidates. Fix or retire them.
