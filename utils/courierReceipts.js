import Account from '../models/Account.js';
import Business from '../models/Business.js';
import CourierReceipt from '../models/CourierReceipt.js';
import JournalEntry from '../models/JournalEntry.js';
import Order from '../models/Order.js';
import ErrorResponse from './errorResponse.js';
import { accountByCode, ensureChart, CODES } from './chartOfAccounts.js';
import { openDateFor, postEntry, reverseEntry } from './ledger.js';
import { pakistanDay } from './pakistanDay.js';
import { courierWalletFor } from './moneyAccounts.js';
import { netOwed } from './courierWallet.js';
import { fromPaisa } from './money.js';
import { parseBusinessDate } from './pakistanDay.js';
import { JOURNAL_SOURCES, ORDER_STATUS, PAYMENT_STATUS } from './constants.js';
import logger from './logger.js';
import { elsewhereReason, invoiceCover, moneyMissingReason } from './couriers/settledBy.js';

/**
 * A PostEx receipt (CPR) added to the courier's wallet.
 *
 * PostEx pays each payout into the merchant's PostEx wallet; the merchant withdraws later. The wallet in B Ledger
 * mirrors that: a parcel's money goes onto it only from the receipt, with PostEx's own figures — never from a
 * calculation. For every parcel on the receipt the question is "what does the wallet hold for it now, and what
 * should it hold": it should hold exactly PostEx's net for the parcel (+ for a delivered one, − for a return or a
 * parcel with no cash), and this posts only the DIFFERENCE, so nothing is ever counted twice.
 *
 *   W   the courier's wallet            R   COD receivable [courier] — what the courier still owes
 *   DC  delivery charges (expense)      RC  return charges (expense)
 *
 *   paid        delivered, COD, unpaid          Dr W net · Cr R booked · the rest to DC (PostEx's fee and 4 % vs what was booked)
 *   topup       delivered, COD, paid by the old wallet job     only net − what it put on W, against DC
 *   charge      no cash / returned, charge not set      Dr DC|RC charge · Cr W charge
 *   moveCharge  charge already set (courier invoice), not on W     Dr R charge · Cr W charge, then the difference
 *   chargeDiff  charge already on W (old job)      only the difference
 *
 * A parcel that is not in B Ledger is IGNORED (the shop is not answerable for parcels made outside the app) and
 * listed with its total. One that B Ledger disagrees with (not yet delivered, already settled by a manual invoice, on
 * another receipt) waits as PENDING with the reason in words; fix it and add the same receipt again.
 */
const DELIVERED_ONCE = [ORDER_STATUS.DELIVERED, ORDER_STATUS.EXCHANGED, ORDER_STATUS.REFUNDED];
const LOCK_MS = 5 * 60 * 1000;

/** Positive paisa = debit, negative = credit. Zero adds nothing. */
const post = (lines, account, paisa, label, party) => {
  if (!paisa) return;
  lines.push({
    account,
    ...(paisa > 0 ? { debitPaisa: paisa } : { creditPaisa: -paisa }),
    label,
    ...(party ? { party } : {})
  });
};

/** What a parcel holds before this receipt touches it — enough to put it back exactly. */
const snapshot = order => ({
  paymentStatus: order.paymentStatus ?? null,
  courierSettlement: order.courierSettlement ?? null,
  deliveryChargePaisa: order.deliveryChargePaisa ?? null,
  deliveryChargeEntry: order.deliveryChargeEntry ?? null,
  returnChargePaisa: order.returnChargePaisa ?? null,
  returnChargeEntry: order.returnChargeEntry ?? null,
  walletPaisa: order.courierBooking?.walletPaisa ?? null,
  settlementDate: order.courierBooking?.settlementDate ?? null,
  codSettledAt: order.courierBooking?.codSettledAt ?? null,
  walletChargeEntry: order.courierBooking?.walletChargeEntry ?? null,
  walletChargedAt: order.courierBooking?.walletChargedAt ?? null
});

const FIELD_OF = {
  paymentStatus: 'paymentStatus',
  courierSettlement: 'courierSettlement',
  deliveryChargePaisa: 'deliveryChargePaisa',
  deliveryChargeEntry: 'deliveryChargeEntry',
  returnChargePaisa: 'returnChargePaisa',
  returnChargeEntry: 'returnChargeEntry',
  walletPaisa: 'courierBooking.walletPaisa',
  settlementDate: 'courierBooking.settlementDate',
  codSettledAt: 'courierBooking.codSettledAt',
  walletChargeEntry: 'courierBooking.walletChargeEntry',
  walletChargedAt: 'courierBooking.walletChargedAt'
};

/** The update that puts a parcel back as `previous` says (a null means it had none). */
const restoreUpdate = previous => {
  const $set = {};
  const $unset = { 'courierBooking.cprNumber': '' };
  for (const [key, field] of Object.entries(FIELD_OF)) {
    if (previous?.[key] === null || previous?.[key] === undefined) $unset[field] = '';
    else $set[field] = previous[key];
  }
  return { $set, $unset };
};

const trackingsOf = order =>
  [order.courierBooking?.trackingNumber, order.trackingId]
    .map(v => String(v ?? '').trim())
    .filter(Boolean);

/**
 * The receipt's Miscellaneous lines. Each is either already booked by an earlier add (`posted`), or waiting for a person's
 * choice: **owed** — PostEx owes it back, so it stays on the courier's account (Dr COD receivable [courier] / Cr wallet) —
 * or **cost** — a delivery cost (Dr Delivery charges / Cr wallet). Nothing is guessed: with no choice there are no lines.
 */
const planMiscellaneous = async ({
  business,
  courier,
  receipt,
  existing,
  choices,
  wallet,
  accounts
}) => {
  const lines = receipt.miscellaneous ?? [];
  if (!lines.length) return [];
  const cns = lines.map(l => l.cn).filter(Boolean);
  const named = cns.length
    ? await Order.find({
        business,
        courier: courier._id,
        status: { $ne: ORDER_STATUS.VOIDED },
        $or: [{ 'courierBooking.trackingNumber': { $in: cns } }, { trackingId: { $in: cns } }]
      })
        .select('orderNumber status courierBooking.trackingNumber trackingId')
        .lean()
    : [];
  return lines.map(l => {
    const done = existing?.miscellaneous?.find(x => x.ref === l.ref && x.entry);
    const choice = done?.choice ?? choices[l.ref] ?? null;
    const order = named.find(o => trackingsOf(o).includes(l.cn));
    const out = {
      ref: l.ref,
      description: l.description,
      cn: l.cn,
      amountPaisa: l.amountPaisa,
      order: order?._id ?? null,
      orderNumber: order?.orderNumber ?? null,
      orderStatus: order?.status ?? null,
      posted: Boolean(done),
      priorEntry: done?.entry ?? null,
      choice,
      lines: []
    };
    if (!done && choice) {
      const label = `Miscellaneous · ${l.ref} · ${l.description}`.slice(0, 120);
      const against = choice === 'owed' ? accounts.R : accounts.DC;
      post(
        out.lines,
        against._id,
        l.amountPaisa,
        label,
        choice === 'owed' ? courier._id : undefined
      );
      post(out.lines, wallet?._id ?? null, -l.amountPaisa, label);
    }
    return out;
  });
};

/**
 * Decide, for every parcel on the receipt, what happens. Reads only — nothing is posted or changed here. `wallet` may be
 * null when the courier has no wallet yet (a preview); the lines then name no account and are never posted.
 */
export const planReceipt = async ({ business, courier, receipt, wallet = null, choices = {} }) => {
  await ensureChart(business);
  const trackings = receipt.rows.map(r => r.tracking);

  const [orders, biz, existing, R, DC, RC] = await Promise.all([
    Order.find({
      business,
      courier: courier._id,
      // A taken-back order never happened, so it is not the parcel on the receipt (the order entered again is).
      status: { $ne: ORDER_STATUS.VOIDED },
      $or: [
        { 'courierBooking.trackingNumber': { $in: trackings } },
        { trackingId: { $in: trackings } }
      ]
    }).lean(),
    Business.findById(business).select('name codTax').lean(),
    CourierReceipt.findOne({ business, courier: courier._id, cprNumber: receipt.cprNumber }).lean(),
    accountByCode(business, CODES.COD_RECEIVABLE),
    accountByCode(business, CODES.DELIVERY_CHARGES),
    accountByCode(business, CODES.RETURN_CHARGES)
  ]);

  // The sale entry of each order (what was booked at delivery) and the entry that paid it, if one did.
  const entryIds = [
    ...new Set(
      orders
        .flatMap(o => [o.saleEntry, o.courierSettlement])
        .filter(Boolean)
        .map(String)
    )
  ];
  const entries = entryIds.length ? await JournalEntry.find({ _id: { $in: entryIds } }).lean() : [];
  const entryById = new Map(entries.map(e => [String(e._id), e]));
  const touchesWallet = entry =>
    Boolean(wallet && entry?.lines.some(l => String(l.account) === String(wallet._id)));

  // Parcels a courier invoice already recorded: this paper leaves them to the invoice (see couriers/settledBy.js).
  const cover = await invoiceCover({ business, courier, orders });

  const ordersByTracking = new Map();
  for (const o of orders) {
    for (const t of trackingsOf(o)) {
      ordersByTracking.set(t, [...(ordersByTracking.get(t) ?? []), o]);
    }
  }
  const before = new Map((existing?.rows ?? []).map(r => [r.tracking, r]));
  const cprDate = parseBusinessDate(receipt.cprDate);

  const rows = receipt.rows.map(row => {
    const base = {
      tracking: row.tracking,
      status: row.status,
      codPaisa: row.codPaisa,
      shippingPaisa: row.shippingPaisa,
      gstPaisa: row.gstPaisa,
      deductionPaisa: row.deductionPaisa,
      whIncomeTaxPaisa: row.whIncomeTaxPaisa ?? null,
      whSalesTaxPaisa: row.whSalesTaxPaisa ?? null,
      netPaisa: row.netPaisa,
      lines: [],
      walletChangePaisa: 0,
      appPaisa: 0,
      alreadyPaisa: 0
    };
    const wait = reason => ({ ...base, outcome: 'pending', reason });
    // A courier invoice already recorded this part: nothing is posted for it here, and any difference is shown in words.
    const elsewhere = (order, inv) => ({
      ...base,
      order: order._id,
      orderNumber: order.orderNumber,
      outcome: 'elsewhere',
      reason: elsewhereReason(inv, 'PostEx', 'PostEx', row.netPaisa)
    });

    if (before.get(row.tracking)?.outcome === 'applied') {
      const done = before.get(row.tracking);
      return { ...base, outcome: 'applied', before: true, case: done.case, order: done.order };
    }
    const found = [...new Set((ordersByTracking.get(row.tracking) ?? []).map(String))];
    const matches = (ordersByTracking.get(row.tracking) ?? []).filter(
      (o, i, all) => all.findIndex(x => String(x._id) === String(o._id)) === i
    );
    if (found.length === 0) return { ...base, outcome: 'ignored', reason: 'Not in B Ledger' };
    if (matches.length > 1)
      return wait('Two orders carry this tracking number — fix one of them in Orders');

    const [order] = matches;
    const withOrder = { ...base, order: order._id, orderNumber: order.orderNumber };
    const onReceipt = order.courierBooking?.cprNumber;
    if (onReceipt && onReceipt !== receipt.cprNumber) {
      return {
        ...withOrder,
        outcome: 'pending',
        reason: `Already settled on receipt ${onReceipt}`
      };
    }
    if (onReceipt === receipt.cprNumber) {
      return {
        ...withOrder,
        outcome: 'applied',
        before: true,
        case: 'already',
        reason: 'Already on this receipt'
      };
    }

    const label = `#${order.orderNumber} · ${row.tracking}`;
    const lines = [];
    let walletChange = 0;
    const toWallet = paisa => {
      walletChange += paisa;
      post(lines, wallet?._id ?? null, paisa, label);
    };
    const to = (account, paisa, party) => post(lines, account._id, paisa, label, party);
    const charge = row.shippingPaisa + row.gstPaisa;
    const previous = snapshot(order);
    const doneBase = { ...withOrder, previous, lines };
    const finish = (kind, extra) => ({
      ...doneBase,
      outcome: 'applied',
      case: kind,
      get walletChangePaisa() {
        return walletChange;
      },
      ...extra
    });
    const chargeAccount = row.status === 'delivered' ? DC : RC;
    const chargeField =
      row.status === 'delivered'
        ? { paisa: 'deliveryChargePaisa', entry: 'deliveryChargeEntry' }
        : { paisa: 'returnChargePaisa', entry: 'returnChargeEntry' };
    const onWallet = Boolean(order.courierBooking?.walletChargeEntry);
    const sets = (entryId, now, more = {}) => ({
      $set: {
        'courierBooking.cprNumber': receipt.cprNumber,
        ...(entryId
          ? { 'courierBooking.walletChargeEntry': entryId, 'courierBooking.walletChargedAt': now }
          : {}),
        ...more
      }
    });

    // ── a delivered parcel ────────────────────────────────────────────────────────────────────────
    if (row.status === 'delivered') {
      if (!DELIVERED_ONCE.includes(order.status)) {
        return wait(
          `B Ledger says ${order.status}. Mark it delivered in Orders, then add this receipt again.`
        );
      }

      if (row.codPaisa > 0) {
        if (order.paymentStatus === PAYMENT_STATUS.UNPAID) {
          const booked = netOwed(order, biz?.codTax, new Map(entries.map(e => [String(e._id), e])));
          toWallet(row.netPaisa);
          to(R, -booked, courier._id);
          to(DC, booked - row.netPaisa);
          return finish('paid', {
            appPaisa: booked,
            update: (entryId, now) => ({
              $set: {
                paymentStatus: PAYMENT_STATUS.PAID,
                courierSettlement: entryId,
                'courierBooking.cprNumber': receipt.cprNumber,
                'courierBooking.walletPaisa': row.netPaisa,
                'courierBooking.settlementDate': cprDate,
                'courierBooking.codSettledAt': now,
                ...(order.deliveryChargePaisa == null
                  ? { deliveryChargePaisa: charge, deliveryChargeEntry: entryId }
                  : {})
              }
            })
          });
        }
        // A courier invoice recorded this COD — into a bank or into the wallet. It is the record: its money is one lump for the
        // whole invoice, so there is no per-parcel figure to top up from. Checked before the old wallet job's top-up, because an
        // invoice into the wallet also "touches the wallet".
        const inv = cover.of(order._id).cod;
        if (inv) return inv.moneyMissing ? wait(moneyMissingReason(inv)) : elsewhere(order, inv);
        const paidBy = entryById.get(String(order.courierSettlement));
        if (order.paymentStatus === PAYMENT_STATUS.PAID && touchesWallet(paidBy)) {
          const had =
            order.courierBooking?.walletPaisa ??
            netOwed(order, biz?.codTax, new Map(entries.map(e => [String(e._id), e])));
          toWallet(row.netPaisa - had);
          to(DC, -(row.netPaisa - had));
          return finish('topup', {
            appPaisa: had,
            alreadyPaisa: had,
            update: () => ({
              $set: {
                'courierBooking.cprNumber': receipt.cprNumber,
                'courierBooking.walletPaisa': row.netPaisa,
                'courierBooking.settlementDate': cprDate
              }
            })
          });
        }
        return wait(
          'Already recorded as paid in B Ledger by something other than a PostEx receipt. Check it in Books, then add this receipt again.'
        );
      }
    } else if (order.status !== ORDER_STATUS.RETURNED) {
      return wait(
        `B Ledger says ${order.status}. Mark it returned in Orders, then add this receipt again.`
      );
    }

    // ── a charge: a returned parcel, or a delivered one with no cash to collect ─────────────────────
    const had = order[chargeField.paisa];
    if (had === null || had === undefined) {
      to(chargeAccount, charge);
      toWallet(-charge);
      return finish('charge', {
        appPaisa: 0,
        update: (entryId, now) =>
          sets(entryId, now, { [chargeField.paisa]: charge, [chargeField.entry]: entryId })
      });
    }
    // A charge a courier invoice already billed is its record — never moved onto the wallet a second time.
    const billed = cover.of(order._id)[row.status === 'delivered' ? 'delivery' : 'return'];
    if (billed) return elsewhere(order, billed);
    if (!onWallet) {
      to(R, had, courier._id);
      toWallet(-had);
      to(chargeAccount, charge - had);
      toWallet(-(charge - had));
      return finish('moveCharge', {
        appPaisa: -had,
        update: (entryId, now) => sets(entryId, now, { [chargeField.paisa]: charge })
      });
    }
    to(chargeAccount, charge - had);
    toWallet(-(charge - had));
    return finish('chargeDiff', {
      appPaisa: -had,
      alreadyPaisa: -had,
      update: (entryId, now) => sets(null, now, { [chargeField.paisa]: charge })
    });
  });

  // PostEx's Miscellaneous lines (not parcels). A person says what each is; until then it is listed with no lines.
  const miscellaneous = await planMiscellaneous({
    business,
    courier,
    receipt,
    existing,
    choices,
    wallet,
    accounts: { R, DC }
  });

  // Plain objects (the getter above is read once here).
  const settled = rows.map(r => ({ ...r, walletChangePaisa: r.walletChangePaisa }));
  const sum = (pick, list = settled) => list.reduce((s, r) => s + pick(r), 0);
  const willAdd = settled.filter(r => r.outcome === 'applied' && !r.before);
  const summary = {
    receiptNetPaisa: receipt.totals.netPaisa,
    ignoredNetPaisa: sum(
      r => r.netPaisa,
      settled.filter(r => r.outcome === 'ignored')
    ),
    pendingNetPaisa: sum(
      r => r.netPaisa,
      settled.filter(r => r.outcome === 'pending')
    ),
    addedBeforeNetPaisa: sum(
      r => r.netPaisa,
      settled.filter(r => r.before)
    ),
    alreadyInWalletPaisa: sum(r => r.alreadyPaisa, willAdd),
    miscellaneousPaisa: miscellaneous.filter(m => !m.posted).reduce((t, m) => t + m.amountPaisa, 0),
    willAddPaisa:
      sum(r => r.walletChangePaisa, willAdd) -
      miscellaneous.filter(m => !m.posted).reduce((t, m) => t + m.amountPaisa, 0),
    willAddCount: willAdd.length,
    pendingCount: settled.filter(r => r.outcome === 'pending').length,
    ignoredCount: settled.filter(r => r.outcome === 'ignored').length,
    addedBeforeCount: settled.filter(r => r.before).length,
    elsewhereCount: settled.filter(r => r.outcome === 'elsewhere').length,
    elsewhereNetPaisa: sum(
      r => r.netPaisa,
      settled.filter(r => r.outcome === 'elsewhere')
    )
  };

  const warnings = [];
  const norm = text =>
    String(text ?? '')
      .trim()
      .toLowerCase();
  if (receipt.merchant && norm(receipt.merchant) !== norm(biz?.name)) {
    warnings.push(
      `PostEx's merchant name is "${receipt.merchant}", this business is "${biz?.name}" — check you chose the right business.`
    );
  }
  if (summary.elsewhereCount > 0 && summary.willAddCount > 0) {
    warnings.push(
      `${summary.elsewhereCount} parcel${summary.elsewhereCount === 1 ? ' was' : 's were'} recorded before by a courier invoice; the other ${summary.willAddCount} go into the wallet. If that invoice was this same payout, check those ${summary.willAddCount} before adding.`
    );
  }
  return {
    rows: settled,
    miscellaneous,
    summary,
    warnings,
    existing,
    accounts: { R, DC, RC },
    cprDate
  };
};

/** The wallet account if the courier has one — without making one (a preview must not change anything). */
const findWallet = (business, courier) => Account.findOne({ business, courier: courier._id });

const refuseUnrelated = (plan, biz) => {
  if (plan.rows.length && plan.rows.every(r => r.outcome === 'ignored')) {
    throw new ErrorResponse(
      `None of these parcels belong to ${biz} in B Ledger — check you chose the right business and courier.`,
      400
    );
  }
};

/** What adding the receipt would do. Posts nothing. */
export const previewReceipt = async ({ business, courier, receipt, choices = {} }) => {
  const [wallet, biz] = await Promise.all([
    findWallet(business, courier),
    Business.findById(business).select('name').lean()
  ]);
  const plan = await planReceipt({ business, courier, receipt, wallet, choices });
  refuseUnrelated(plan, biz?.name ?? 'this business');
  return plan;
};

/**
 * Add the receipt to the courier's wallet: one journal entry for everything that can go on now, dated the receipt's
 * own date; every parcel tagged with the receipt number. Adding the same receipt again only finishes the parcels that
 * were waiting. Safe against two taps at once (a lock on the receipt, and each parcel is claimed before anything posts).
 */
export const importReceipt = async ({ business, courier, receipt, userId, choices = {} }) => {
  const biz = await Business.findById(business).select('name').lean();
  const wallet = await courierWalletFor(business, courier, userId);

  let doc = await CourierReceipt.findOne({
    business,
    courier: courier._id,
    cprNumber: receipt.cprNumber
  });
  if (!doc) {
    try {
      doc = await CourierReceipt.create({
        business,
        courier: courier._id,
        cprNumber: receipt.cprNumber,
        cprDate: parseBusinessDate(receipt.cprDate),
        merchant: receipt.merchant,
        totals: receipt.totals,
        importedBy: userId
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      doc = await CourierReceipt.findOne({
        business,
        courier: courier._id,
        cprNumber: receipt.cprNumber
      });
    }
  }
  const locked = await CourierReceipt.findOneAndUpdate(
    {
      _id: doc._id,
      $or: [
        { applyingAt: { $exists: false } },
        { applyingAt: { $lt: new Date(Date.now() - LOCK_MS) } }
      ]
    },
    { $set: { applyingAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!locked)
    throw new ErrorResponse('This receipt is being added right now. Try again in a moment.', 409);

  let claimed = [];
  let entry = null;
  try {
    const plan = await planReceipt({ business, courier, receipt, wallet, choices });
    refuseUnrelated(plan, biz?.name ?? 'this business');

    // Nothing about a Miscellaneous line is guessed: every line not yet booked needs a person's choice first.
    const known = new Set((receipt.miscellaneous ?? []).map(m => m.ref));
    if (Object.keys(choices).some(ref => !known.has(ref)))
      throw new ErrorResponse(
        'A choice names a Miscellaneous line that is not on this receipt',
        400
      );
    const openMisc = plan.miscellaneous.filter(m => !m.posted);
    if (openMisc.some(m => !m.choice))
      throw new ErrorResponse('Say what each Miscellaneous line is', 400);

    const now = new Date();
    // Claim each parcel first: a parcel changed since the plan, or on another receipt, is left out.
    const candidates = plan.rows.filter(r => r.outcome === 'applied' && !r.before);
    const results = await Promise.all(
      candidates.map(r =>
        Order.updateOne(
          { _id: r.order, 'courierBooking.cprNumber': { $exists: false } },
          { $set: { 'courierBooking.cprNumber': receipt.cprNumber } }
        )
      )
    );
    claimed = candidates.filter((_, i) => results[i].modifiedCount === 1);
    for (const r of candidates) {
      if (!claimed.includes(r)) {
        r.outcome = 'pending';
        r.reason = 'Changed while the receipt was being added — add it again';
        r.lines = [];
      }
    }

    const lines = [...claimed.flatMap(r => r.lines), ...openMisc.flatMap(m => m.lines)];
    if (lines.length) {
      // PostEx's paper can arrive after its week is locked: it goes on the first open day, and the memo says why.
      const { date, movedFrom } = await openDateFor(business, plan.cprDate);
      const parcels = [
        `${claimed.length} parcel${claimed.length === 1 ? '' : 's'}`,
        ...(openMisc.length ? [`${openMisc.length} Miscellaneous`] : [])
      ].join(', ');
      entry = await postEntry({
        business,
        date,
        memo: movedFrom
          ? `PostEx receipt ${receipt.cprNumber} — ${parcels} — paid ${pakistanDay(movedFrom)}, books locked through ${pakistanDay(new Date(date.getTime() - 1))}`
          : `PostEx receipt ${receipt.cprNumber} — ${parcels}`,
        source: { kind: JOURNAL_SOURCES.COURIER_RECEIPT, ref: String(doc._id) },
        lines,
        userId
      });
    }
    await Promise.all(
      claimed.map(r => Order.updateOne({ _id: r.order }, r.update(entry?._id, now)))
    );

    const saved = plan.rows.map(r => ({
      tracking: r.tracking,
      status: r.status,
      codPaisa: r.codPaisa,
      shippingPaisa: r.shippingPaisa,
      gstPaisa: r.gstPaisa,
      deductionPaisa: r.deductionPaisa,
      whIncomeTaxPaisa: r.whIncomeTaxPaisa ?? null,
      whSalesTaxPaisa: r.whSalesTaxPaisa ?? null,
      netPaisa: r.netPaisa,
      order: r.order,
      outcome: r.outcome,
      case: r.case,
      reason: r.reason,
      entry: claimed.includes(r) ? entry?._id : undefined,
      previous: claimed.includes(r) ? r.previous : undefined
    }));
    // A parcel finished by an earlier run keeps its own entry and snapshot.
    const earlier = new Map(doc.rows.map(r => [r.tracking, r]));
    for (const r of saved) {
      const old = earlier.get(r.tracking);
      if (
        old?.outcome === 'applied' &&
        r.outcome === 'applied' &&
        !claimed.some(c => c.tracking === r.tracking)
      ) {
        Object.assign(r, { entry: old.entry, previous: old.previous, case: old.case });
      }
    }
    await CourierReceipt.updateOne(
      { _id: doc._id },
      {
        $set: {
          rows: saved,
          merchant: receipt.merchant,
          totals: receipt.totals,
          miscellaneous: plan.miscellaneous.map(m => ({
            ref: m.ref,
            description: m.description,
            cn: m.cn,
            amountPaisa: m.amountPaisa,
            choice: m.choice ?? undefined,
            entry: m.posted ? m.priorEntry : entry?._id,
            order: m.order ?? undefined
          }))
        },
        ...(entry ? { $push: { entries: entry._id } } : {})
      }
    );
    logger.info(
      { receipt: receipt.cprNumber, parcels: claimed.length, entry: entry && String(entry._id) },
      'postex receipt added to the courier wallet'
    );
    return { ...plan, entry };
  } catch (err) {
    // Leave nothing half-done. An entry already posted is reversed (otherwise adding the receipt again would post its
    // money a second time), and every parcel this run claimed goes back exactly as it was, so the receipt can be
    // added again cleanly.
    if (entry) {
      await reverseEntry(entry._id, {
        userId,
        memo: `PostEx receipt ${receipt.cprNumber} could not be finished — undone`
      }).catch(undoErr =>
        logger.error({ err: undoErr, entry: String(entry._id) }, 'postex receipt: undo failed')
      );
    }
    await Promise.all(
      claimed.map(r =>
        Order.updateOne(
          { _id: r.order, 'courierBooking.cprNumber': receipt.cprNumber },
          restoreUpdate(r.previous)
        )
      )
    );
    throw err;
  } finally {
    await CourierReceipt.updateOne({ _id: doc._id }, { $unset: { applyingAt: '' } });
  }
};

/**
 * Called when an entry made from a receipt is reversed in the journal: every parcel that entry settled goes back to
 * exactly what it was, and its row waits again — so the receipt can be added again after the cause is fixed.
 */
export const undoCourierReceipt = async entryId => {
  // A TCS statement is undone by utils/tcsStatements.js (its own parts and markers).
  const doc = await CourierReceipt.findOne({ entries: entryId, provider: { $ne: 'tcs' } });
  if (!doc) return;
  const rows = doc.rows.filter(r => String(r.entry) === String(entryId));
  await Promise.all(
    rows.filter(r => r.order).map(r => Order.updateOne({ _id: r.order }, restoreUpdate(r.previous)))
  );
  for (const r of rows) {
    r.outcome = 'pending';
    r.reason = 'Undone — add the receipt again to put it back';
    r.entry = undefined;
    r.previous = undefined;
  }
  // A Miscellaneous line this entry booked is open again, and asks for its choice again.
  for (const m of doc.miscellaneous ?? []) {
    if (String(m.entry) === String(entryId)) {
      m.entry = undefined;
      m.choice = undefined;
    }
  }
  doc.entries = doc.entries.filter(e => String(e) !== String(entryId));
  doc.markModified('rows');
  await doc.save();
};

/** The receipts already added for a courier, newest first, with how many parcels are on, waiting and ignored. */
export const listReceipts = async ({ business, courier }) => {
  const docs = await CourierReceipt.find({ business, courier })
    .sort({ cprDate: -1 })
    .select('-rows.previous')
    .lean();
  return docs.map(d => ({
    _id: d._id,
    provider: d.provider ?? 'postex',
    cprNumber: d.cprNumber,
    cprDate: d.cprDate,
    merchant: d.merchant,
    totals: d.totals,
    counts: {
      applied: d.rows.filter(r => r.outcome === 'applied').length,
      pending: d.rows.filter(r => r.outcome === 'pending').length,
      ignored: d.rows.filter(r => r.outcome === 'ignored').length
    },
    addedAt: d.createdAt
  }));
};

/**
 * What the screen gets: rupees (the API's unit) and only what a person needs — never the journal lines or the undo
 * snapshots the plan carries.
 */
export const presentPlan = (plan, receipt, entry = null) => ({
  receipt: {
    cprNumber: receipt.cprNumber,
    cprDate: receipt.cprDate,
    merchant: receipt.merchant,
    net: fromPaisa(receipt.totals.netPaisa),
    delivered: receipt.totals.delivered,
    returned: receipt.totals.returned
  },
  summary: {
    receiptNet: fromPaisa(plan.summary.receiptNetPaisa),
    ignoredNet: fromPaisa(plan.summary.ignoredNetPaisa),
    pendingNet: fromPaisa(plan.summary.pendingNetPaisa),
    alreadyInWallet: fromPaisa(plan.summary.alreadyInWalletPaisa),
    willAdd: fromPaisa(plan.summary.willAddPaisa),
    miscellaneous: fromPaisa(plan.summary.miscellaneousPaisa ?? 0),
    addedBeforeNet: fromPaisa(plan.summary.addedBeforeNetPaisa),
    willAddCount: plan.summary.willAddCount,
    pendingCount: plan.summary.pendingCount,
    ignoredCount: plan.summary.ignoredCount,
    addedBeforeCount: plan.summary.addedBeforeCount,
    elsewhereCount: plan.summary.elsewhereCount,
    elsewhereNet: fromPaisa(plan.summary.elsewhereNetPaisa)
  },
  rows: plan.rows.map(r => ({
    tracking: r.tracking,
    status: r.status,
    outcome: r.outcome,
    before: Boolean(r.before),
    case: r.case ?? null,
    reason: r.reason ?? null,
    orderNumber: r.orderNumber ?? null,
    net: fromPaisa(r.netPaisa),
    // How far PostEx's figure is from what the app had for the parcel (0 when they agree or there was none).
    difference: r.outcome === 'applied' && !r.before ? fromPaisa(r.netPaisa - r.appPaisa) : 0
  })),
  miscellaneous: (plan.miscellaneous ?? []).map(m => ({
    ref: m.ref,
    description: m.description,
    cn: m.cn,
    amount: fromPaisa(m.amountPaisa),
    order: m.order ? String(m.order) : null,
    orderNumber: m.orderNumber,
    orderStatus: m.orderStatus,
    posted: m.posted,
    choice: m.choice
  })),
  warnings: plan.warnings,
  entry: entry ? String(entry._id) : null
});
