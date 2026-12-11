import Account from '../../models/Account.js';
import CourierInvoice from '../../models/CourierInvoice.js';
import JournalEntry from '../../models/JournalEntry.js';
import { JOURNAL_SOURCES } from '../constants.js';
import { fromPaisa } from '../money.js';

/**
 * Whether a courier invoice already recorded a parcel's money — one rule for PostEx receipts, TCS statements and TCS's own
 * payment figures, so the same money is never counted twice.
 *
 * An invoice's money and its receivable are each ONE line for the whole invoice, and any shortfall stays on the courier's
 * Khata as a whole, so there is no per-parcel figure a later paper could top up from. A parcel (or a charge) an invoice
 * settled is therefore left to the invoice: the paper shows it as "already in your books", with any difference in words.
 */

// A charge set by one of these was already paid in cash or on a paper — never moved onto the wallet again.
export const SETTLED_BY = new Set([
  JOURNAL_SOURCES.COURIER_INVOICE,
  JOURNAL_SOURCES.COURIER_RECEIPT,
  JOURNAL_SOURCES.COURIER_PAYMENT
]);

/**
 * The courier invoices covering a set of orders: `of(orderId)` → `{ cod, delivery, return }`, each an invoice summary or
 * undefined. Only invoices recorded in the app are found; a parcel the retired hourly job paid has no invoice and is untouched.
 */
export const invoiceCover = async ({ business, courier, orders }) => {
  const ids = orders.map(o => o._id);
  const byOrder = new Map();
  if (ids.length) {
    const invoices = await CourierInvoice.find({
      business,
      courier: courier._id,
      $or: [{ codOrders: { $in: ids } }, { 'charges.order': { $in: ids } }]
    }).lean();

    const entryIds = invoices
      .flatMap(i => [i.entry, ...(i.moneyEntries ?? []).map(m => m.entry)])
      .filter(Boolean);
    const entries = entryIds.length
      ? await JournalEntry.find({ _id: { $in: entryIds } })
          .select('lines.account lines.debitPaisa')
          .lean()
      : [];
    const entryById = new Map(entries.map(e => [String(e._id), e]));
    const accountIds = [
      ...new Set(
        entries.flatMap(e => e.lines.filter(l => l.debitPaisa > 0).map(l => String(l.account)))
      )
    ];
    const accounts = accountIds.length
      ? await Account.find({ _id: { $in: accountIds }, moneyKind: { $exists: true } })
          .select('name')
          .lean()
      : [];
    const nameOf = new Map(accounts.map(a => [String(a._id), a.name]));

    const summary = inv => {
      const names = new Set();
      for (const id of [inv.entry, ...(inv.moneyEntries ?? []).map(m => m.entry)]) {
        for (const l of entryById.get(String(id))?.lines ?? []) {
          if (l.debitPaisa > 0 && nameOf.has(String(l.account)))
            names.add(nameOf.get(String(l.account)));
        }
      }
      return {
        number: inv.invoiceNumber ?? null,
        date: inv.invoiceDate ?? inv.createdAt ?? null,
        into: names.size ? [...names].join(', ') : null,
        expectedPaisa: inv.expectedPaisa ?? 0,
        receivedPaisa: inv.receivedPaisa ?? 0,
        // COD parcels were marked paid but NO money was recorded for them (an old invoice). A courier that paid short is not
        // this: the shortfall stays on its Khata, and the invoice is still the record for its parcels.
        moneyMissing:
          (inv.codOrders ?? []).length > 0 &&
          (inv.expectedPaisa ?? 0) > 0 &&
          (inv.receivedPaisa ?? 0) <= 0
      };
    };
    const put = (order, kind, inv) => {
      const key = String(order);
      byOrder.set(key, { ...byOrder.get(key), [kind]: summary(inv) });
    };
    for (const inv of invoices) {
      for (const o of inv.codOrders ?? []) put(o, 'cod', inv);
      for (const c of inv.charges ?? []) put(c.order, c.kind, inv);
    }
  }
  return { of: orderId => byOrder.get(String(orderId)) ?? {} };
};

const rs = paisa =>
  `Rs ${fromPaisa(paisa).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const label = inv => (inv.number ? `invoice ${inv.number}` : 'an invoice with no number');

/**
 * What the paper says about a parcel an invoice already recorded. `figurePaisa` is the paper's own figure for the part, so
 * a difference is visible; nothing is posted for it.
 */
export const elsewhereReason = (inv, courierName, paperName, figurePaisa) =>
  `Already recorded by courier ${label(inv)} ${inv.into ? `into ${inv.into}` : ''}`.trim() +
  `. ${paperName} says ${rs(figurePaisa)} for this part; the invoice has no figure per parcel, so nothing was added.`;

/** An invoice marked the parcel paid but no money was recorded for it — recording it is the invoice's job, first. */
export const moneyMissingReason = inv =>
  `Courier ${label(inv)} marked this paid but no money was recorded. Record where it arrived (Khata → Courier invoices), then add this again.`;
