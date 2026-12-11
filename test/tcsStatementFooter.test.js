import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseTcsStatement } from '../utils/couriers/tcsStatement.js';

/**
 * A full page of a TCS statement prints "Page N of" and its total at the far edge, which is the last row's stretch of x.
 * The lone digit used to land in that row's Net cell, and the whole statement was refused. The fixtures are real
 * statements with every personal item masked (scripts/scrubTcsStatement.mjs); no PDF is kept in the repository.
 */
const load = name =>
  JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const rowOf = (statement, tracking) => statement.rows.find(r => r.tracking === tracking);

test('a statement whose last row of page 2 ends beside the page footer reads fully (31 rows)', () => {
  const { statement, problems } = parseTcsStatement(load('tcs-statement-2026-11b.json'));
  assert.deepEqual(problems, []);
  assert.equal(statement.invoiceNumber, 'FSDGEW2233171');
  assert.equal(statement.rows.length, 31);
  assert.equal(statement.totals.codCollectedPaisa, 8217500);
  assert.equal(statement.totals.gstWhPaisa, 164400);
  assert.equal(statement.totals.itWhPaisa, 164400);
  assert.equal(statement.totals.notificationPaisa, 15500);
  assert.equal(statement.totals.netPayablePaisa, 6831600);
  const hit = rowOf(statement, '774888727784');
  assert.equal(hit.status, 'in-process');
  assert.equal(hit.shippingPaisa, 13200);
  assert.equal(hit.netPaisa, -19944);
});

test('a longer statement reads fully (67 rows), including the row that sat beside a footer', () => {
  const { statement, problems } = parseTcsStatement(load('tcs-statement-2026-12a.json'));
  assert.deepEqual(problems, []);
  assert.equal(statement.invoiceNumber, 'FSDGEW2261514');
  assert.equal(statement.rows.length, 67);
  assert.equal(statement.totals.codCollectedPaisa, 30165000);
  assert.equal(statement.totals.gstWhPaisa, 603300);
  assert.equal(statement.totals.itWhPaisa, 603300);
  assert.equal(statement.totals.notificationPaisa, 24500);
  assert.equal(statement.totals.netPayablePaisa, 26964500);
  const delivered = rowOf(statement, '774888727805');
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.codPaisa, 1187500);
  assert.equal(delivered.shippingPaisa, 18400);
  assert.equal(delivered.netPaisa, 1088503);
  assert.equal(rowOf(statement, '774888727840').netPaisa, 1106322);
});

test('a footer digit put beside the last row does not change its net', () => {
  const items = load('tcs-statement-2026-11b.json');
  // A hand-made footer: "Page 9 of" and its total at the far edge, in the pre-schedule and net bands.
  const last = Math.max(...items.filter(i => i.page === 2).map(i => i.x));
  items.push(
    { page: 2, x: last + 1, y: 742, str: 'Page 9 of' },
    { page: 2, x: last + 1, y: 778, str: '9' }
  );
  const { statement, problems } = parseTcsStatement(items);
  assert.deepEqual(problems, []);
  assert.equal(statement.rows.length, 31);
});

test('the fixtures hold no personal data', () => {
  for (const name of ['tcs-statement-2026-11b.json', 'tcs-statement-2026-12a.json']) {
    const text = fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /PK\d{2}[A-Z]{4}|\d{5}-\d{7}-\d|\b03\d{9}\b/);
  }
});
