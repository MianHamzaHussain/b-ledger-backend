import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTLED_BY, elsewhereReason, moneyMissingReason } from '../utils/couriers/settledBy.js';
import { JOURNAL_SOURCES } from '../utils/constants.js';

/** One rule for "a courier invoice already recorded this", shared by PostEx receipts, TCS statements and TCS's own payments. */
test('a charge set by an invoice, a receipt or a TCS payment is never moved onto the wallet again', () => {
  for (const kind of [
    JOURNAL_SOURCES.COURIER_INVOICE,
    JOURNAL_SOURCES.COURIER_RECEIPT,
    JOURNAL_SOURCES.COURIER_PAYMENT
  ]) {
    assert.ok(SETTLED_BY.has(kind), kind);
  }
  // Money recorded afterwards for an invoice is not a charge-setting entry.
  assert.equal(SETTLED_BY.has(JOURNAL_SOURCES.COURIER_INVOICE_MONEY), false);
});

test('the words name the invoice, where the money went and the paper’s own figure', () => {
  const inv = { number: 'INV-9', into: 'Meezan Bank' };
  const text = elsewhereReason(inv, 'PostEx', 'PostEx', 363100);
  assert.match(text, /courier invoice INV-9 into Meezan Bank/);
  assert.match(text, /PostEx says Rs 3,631/);
  assert.match(
    elsewhereReason({ number: null, into: null }, 'PostEx', 'PostEx', 100),
    /an invoice with no number/
  );
  assert.match(moneyMissingReason(inv), /no money was recorded/);
  assert.doesNotMatch(text + moneyMissingReason(inv), /undo/i);
});
