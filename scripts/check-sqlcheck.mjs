// Checks the pure parts of public/admin/sqlcheck.js (reading sample tables, building
// the setup SQL, comparing results) in Node. The part that runs SQLite in the browser
// is checked by hand (README, "SQL check"). Run by npm test.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = readFileSync(new URL('../public/admin/sqlcheck.js', import.meta.url), 'utf8');
const ctx = { window: {} };
vm.runInNewContext(code, ctx);
const { parseTables, setupSql, compare, isDml } = ctx.window.TaloSqlCheck;
// Values come from another realm (vm), so compare them as JSON.
const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));

const md = `Table: orders
| order_id | customer_id | amount | note |
|---|---|---|---|
| 1 | 10 | 250 | first |
| 2 | 11 | NULL | it's late |

**customers**
| id | name |
|:--|--:|
| 10 | Asha |`;
const t = parseTables(md);
assert.equal(t.length, 2);
assert.equal(t[0].name, 'orders');
same(t[0].cols, ['order_id', 'customer_id', 'amount', 'note']);
same(t[0].rows[1], ['2', '11', 'NULL', "it's late"]);
assert.equal(t[1].name, 'customers');
const setup = setupSql(t);
assert.match(setup, /CREATE TABLE "orders" \("order_id" NUMERIC, "customer_id" NUMERIC, "amount" NUMERIC, "note" TEXT\);/);
assert.match(setup, /INSERT INTO "orders" VALUES \(2, 11, NULL, 'it''s late'\);/);
// A table with no |---| rule: the first row is the header.
same(parseTables('| a | b |\n| 1 | 2 |')[0], { name: 't1', cols: ['a', 'b'], rows: [['1', '2']] });

const exp = { cols: ['customer_id', 'total'], rows: [['12', '400'], ['10', '300']] };
same(compare({ cols: ['c', 't'], rows: [[10, 300], [12, 400.0]] }, exp, false), { same: true });
assert.equal(compare({ cols: ['c', 't'], rows: [[10, 300], [12, 400]] }, exp, true).same, false);
assert.equal(compare({ cols: ['c'], rows: [[10]] }, exp, false).same, false);
assert.equal(compare({ cols: ['c', 't'], rows: [[12, 400]] }, exp, false).same, false);
assert.equal(compare({ cols: ['c', 't'], rows: [] }, null, false), null);
// Questions that change data are checked by the tables they leave.
assert.equal(isDml("UPDATE orders SET amount = 0 WHERE amount IS NULL;"), true);
assert.equal(isDml("DELETE FROM t; INSERT INTO t VALUES (1)"), true);
assert.equal(isDml("UPDATE t SET a = 1; SELECT * FROM t"), false); // ends with a SELECT: its result counts
assert.equal(isDml("SELECT 'update me' FROM t -- delete"), false);
assert.equal(isDml("WITH x AS (SELECT 1) SELECT * FROM x"), false);
console.log('SQL check helpers OK.');
