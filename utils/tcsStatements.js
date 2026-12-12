import Account from '../models/Account.js';
import Business from '../models/Business.js';
import CourierReceipt from '../models/CourierReceipt.js';
import CourierStatementClaim from '../models/CourierStatementClaim.js';
import JournalEntry from '../models/JournalEntry.js';
import Order from '../models/Order.js';
import Party from '../models/Party.js';
import ErrorResponse from './errorResponse.js';
import { accountByCode, ensureChart, CODES } from './chartOfAccounts.js';
import { openDateFor, postEntry, reverseEntry } from './ledger.js';
import { courierWalletFor } from './moneyAccounts.js';
import { netOwed } from './courierWallet.js';
import { computeRemittance } from './orderPosting.js';
import { fromPaisa, toPaisa } from './money.js';
import { pakistanDay, parseBusinessDate } from './pakistanDay.js';
import { tcsAccountKey } from './couriers/tcsAccount.js';
import { JOURNAL_SOURCES, ORDER_STATUS, PAYMENT_STATUS } from './constants.js';
import logger from './logger.js';
import { elsewhereReason, invoiceCover, moneyMissingReason } from './couriers/settledBy.js';

/**
 * A TCS "Payment Detail" statement added to the courier's wallet — the TCS twin of the PostEx receipt (utils/courierReceipts.js).
 *
 * TCS pays by bank transfer, weekly, while a statement covers a month, so the statement moves each parcel's money onto the
 * courier's WALLET and the transfer is recorded later with Move money. TCS's own figures win: the books must match its
 * statement, so every difference from what B Ledger expected is its OWN line with a plain label, never folded into another.
 *
 * A statement row is split into up to two PARTS, each settled once (keyed CN + part), so a parcel's charge can come in one
 * statement and its COD in the next without counting anything twice:
 *   cod     a delivered row: Dr W TCS's net · Cr R what the sale booked, the rest line by line (below)
 *   charge  a row with no COD (in process, returned): Dr DC|RC TCS's charge · Cr W — or, if a charge was already set,
 *           Dr R that charge · Cr W TCS's charge, and the gap as "Courier charge difference"
 *
 *   W  the courier's wallet            R   COD receivable [courier]        DC / RC  delivery / return charges
 *
 * The cod part's rest: the tax TCS kept against what the sale booked ("Tax difference"), TCS's extra non-filer tax by the
 * statement's choice (left on R: TCS owes it back · advance tax · a cost), and the row's own charge against what was booked.
 * Nothing here ever changes an order's status (TCS's word is billing status, not where the parcel is), and the business's COD
 * tax setting stays as it is.
 */
const DELIVERED_ONCE = [ORDER_STATUS.DELIVERED, ORDER_STATUS.EXCHANGED, ORDER_STATUS.REFUNDED];
const LOCK_MS = 5 * 60 * 1000;
const SALES_TAX_ON_NOTIFICATION = 1.16;
export const TAX_CHOICES = ['owed', 'advance', 'cost'];

/** Positive paisa = debit, negative = credit. Zero adds nothing. */
export const post = (lines, account, paisa, label, party) => {
  if (!paisa) return;
  lines.push({
    account,
    ...(paisa > 0 ? { debitPaisa: paisa } : { creditPaisa: -paisa }),
    label,
    ...(party ? { party } : {})
  });
};

export const money = paisa => {
  const rupees = paisa / 100;
  return `Rs ${Number.isInteger(rupees) ? rupees.toLocaleString('en-PK') : rupees.toLocaleString('en-PK', { minimumFractionDigits: 2 })}`;
};

/** What a parcel holds before this statement touches it — enough to put it back exactly. */
export const snapshot = order => ({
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
  walletChargedAt: order.courierBooking?.walletChargedAt ?? null,
  tcsCod: order.courierBooking?.tcsStatement?.cod ?? null,
  tcsCharge: order.courierBooking?.tcsStatement?.charge ?? null,
  tcsPaidCharge: order.courierBooking?.tcsPaid?.chargePaisa ?? null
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
  walletChargedAt: 'courierBooking.walletChargedAt',
  tcsCod: 'courierBooking.tcsStatement.cod',
  tcsCharge: 'courierBooking.tcsStatement.charge',
  tcsPaidCharge: 'courierBooking.tcsPaid.chargePaisa'
};

/** The update that puts a parcel back as `previous` says (a null means it had none). Only the fields this part changed. */
export const restoreUpdate = (previous, part) => {
  const $set = {};
  const $unset = {};
  const keys = Object.keys(FIELD_OF).filter(k =>
    part === 'cod'
      ? !['returnChargePaisa', 'returnChargeEntry', 'tcsCharge', 'tcsPaidCharge'].includes(k)
      : ![
          'paymentStatus',
          'courierSettlement',
          'settlementDate',
          'codSettledAt',
          'tcsCod',
          'walletPaisa'
        ].includes(k)
  );
  for (const key of keys) {
    const field = FIELD_OF[key];
    if (previous?.[key] === null || previous?.[key] === undefined) $unset[field] = '';
    else $set[field] = previous[key];
  }
  return { $set, $unset };
};

const trackingsOf = order =>
  [order.courierBooking?.trackingNumber, order.trackingId]
    .map(v => String(v ?? '').trim())
    .filter(Boolean);

/** A delivered row that carried COD: its money and its own charge are two parts, each settled once. */
const isCodRow = row => row.status === 'delivered' && row.hasCod && row.codPaisa > 0;

/** The parts a statement row holds: none, one (a charge with no COD) or two (a delivered COD row: its money, then its charge). */
const partsOf = row => {
  if (isCodRow(row)) return chargeOf(row) !== 0 ? ['cod', 'charge'] : ['cod'];
  if (row.netPaisa !== 0 || row.shippingPaisa > 0) return ['charge'];
  return [];
};

/** What TCS took for the parcel's own charge, from its own columns: COD − the three withholdings − its net. */
const chargeOf = row =>
  row.codPaisa - row.gstWhPaisa - row.itWhPaisa - row.extraWhPaisa - row.netPaisa;

/** The charge the sale itself booked against Delivery charges (typed in at delivery), in paisa. */
export const bookedChargeOf = (order, entryMap, DC) => {
  const sale = entryMap.get(String(order.saleEntry));
  return sale
    ? sale.lines
        .filter(l => String(l.account) === String(DC._id))
        .reduce((s, l) => s + (l.debitPaisa || 0) - (l.creditPaisa || 0), 0)
    : 0;
};

/** This parcel's own charge was already settled — on a statement or from TCS's own payment figures. */
export const tcsChargeDone = order =>
  Boolean(order.courierBooking?.tcsStatement?.charge || order.courierBooking?.tcsPaid?.charge);

/**
 * The money lines of a COD part — shared by the statement and by TCS's own payment figures, so the two can never book a
 * parcel differently. The wallet gets COD less the three withholdings; R is cleared at what the sale booked; the rest is
 * its own named line: the tax TCS kept against what the sale booked, TCS's extra non-filer tax by `taxChoice`, and — only
 * when this parcel's charge will not be settled on its own — the charge the sale booked.
 */
export const codPartPosting = ({
  order,
  tracking,
  codPaisa,
  gstWhPaisa,
  itWhPaisa,
  extraWhPaisa,
  chargePaisa,
  codTax,
  entryMap,
  accounts,
  walletId,
  courierId,
  taxChoice
}) => {
  const { R, DC, SALES_TAX, WHT_ASSET, WHT_COST, taxAccount } = accounts;
  const label = `#${order.orderNumber} · ${tracking}`;
  const lines = [];
  const bookedCharge = bookedChargeOf(order, entryMap, DC);
  // The charge the sale booked moves onto R when this parcel's charge is settled (before, or by its own part): R then
  // holds it, and the charge part pays it off against the wallet.
  const chargeMovedBack = bookedCharge > 0 && (tcsChargeDone(order) || chargePaisa !== 0);
  const booked = netOwed(order, codTax, entryMap) + (chargeMovedBack ? bookedCharge : 0);
  const expected = computeRemittance(codPaisa, 0, codTax);
  const walletPaisa = codPaisa - gstWhPaisa - itWhPaisa - extraWhPaisa;

  post(lines, walletId, walletPaisa, label);
  post(lines, R._id, -booked, label, courierId);
  // The tax TCS kept against what the sale booked — normally nothing at 4 %.
  post(
    lines,
    SALES_TAX._id,
    gstWhPaisa - expected.salesTaxPaisa,
    `Tax difference (TCS kept ${money(gstWhPaisa)}, expected ${money(expected.salesTaxPaisa)}) · ${tracking}`
  );
  post(
    lines,
    taxAccount._id,
    itWhPaisa - expected.whtPaisa,
    `Tax difference (TCS kept ${money(itWhPaisa)}, expected ${money(expected.whtPaisa)}) · ${tracking}`
  );
  // TCS's extra 2 % for a "non-filer": by the choice.
  const extraLabel = `Extra 2% tax kept by TCS (non-filer) · ${tracking}`;
  if (taxChoice === 'owed') post(lines, R._id, extraWhPaisa, extraLabel, courierId);
  else if (taxChoice === 'advance') post(lines, WHT_ASSET._id, extraWhPaisa, extraLabel);
  else post(lines, WHT_COST._id, extraWhPaisa, extraLabel);
  // A charge the sale booked that TCS did not bill at all (its own part is not there): taken back off the books.
  if (bookedCharge > 0 && !chargeMovedBack) {
    post(lines, DC._id, -bookedCharge, `Courier charge difference · ${tracking}`);
  }
  return { lines, walletPaisa, booked };
};

/**
 * The money lines of a charge part. Nothing set on the order yet: Dr Delivery|Return charges · Cr W, and the order's charge
 * becomes TCS's. A charge already set and owed on R: Dr R that charge · Cr W TCS's, the gap its own line. `null` when the
 * charge is already on the wallet. `kind` is `charge` or `moveCharge`.
 */
export const chargePartPosting = ({
  order,
  tracking,
  chargePaisa,
  returned,
  accounts,
  walletId,
  courierId
}) => {
  const { R, DC, RC } = accounts;
  const label = `#${order.orderNumber} · ${tracking}`;
  const chargeAccount = returned ? RC : DC;
  const field = returned
    ? { paisa: 'returnChargePaisa', entry: 'returnChargeEntry' }
    : { paisa: 'deliveryChargePaisa', entry: 'deliveryChargeEntry' };
  const had = order[field.paisa];
  const lines = [];
  if (had === null || had === undefined) {
    post(lines, chargeAccount._id, chargePaisa, label);
    post(lines, walletId, -chargePaisa, label);
    return { kind: 'charge', lines, walletChange: -chargePaisa, field, had: null, appPaisa: 0 };
  }
  if (order.courierBooking?.walletChargeEntry) return null;
  post(lines, R._id, had, label, courierId);
  post(lines, walletId, -had, label);
  post(lines, chargeAccount._id, chargePaisa - had, `Courier charge difference · ${tracking}`);
  post(lines, walletId, -(chargePaisa - had), label);
  return { kind: 'moveCharge', lines, walletChange: -chargePaisa, field, had, appPaisa: -had };
};

/** The wallet account if the courier has one — without making one (a preview must not change anything). */
const findWallet = (business, courier) => Account.findOne({ business, courier: courier._id });

/** A statement for another TCS account than this courier's is refused; the first statement sets the courier's account. */
const assertAccount = (courier, statement) => {
  const key = tcsAccountKey(statement.accountNumber);
  // The courier's own connection (once it exists) names its TCS account too: the statement must be for that one.
  const known = [courier.statementAccountKey, courier.integration?.accountKey].filter(Boolean);
  if (known.some(k => k !== key)) {
    throw new ErrorResponse('This statement is for another TCS account.', 400);
  }
  return key;
};

/**
 * Decide, for every part of every row, what happens. Reads only — nothing is posted or changed here. `wallet` may be null
 * when the courier has no wallet yet (a preview); the lines then name no account and are never posted.
 */
export const planTcsStatement = async ({
  business,
  courier,
  statement,
  wallet = null,
  taxChoice = 'owed',
  statementCharges = false,
  statementChargesAs = 'cost'
}) => {
  if (!TAX_CHOICES.includes(taxChoice))
    throw new ErrorResponse('Choose what to do with the extra tax', 400);
  await ensureChart(business);
  const accountKey = assertAccount(courier, statement);
  const trackings = statement.rows.map(r => r.tracking);

  const [orders, biz, existing, R, DC, RC, SALES_TAX, WHT_ASSET, WHT_COST, claim] =
    await Promise.all([
      Order.find({
        business,
        courier: courier._id,
        // A taken-back order never happened, so it is not the parcel on the paper (the order entered again is).
        status: { $ne: ORDER_STATUS.VOIDED },
        $or: [
          { 'courierBooking.trackingNumber': { $in: trackings } },
          { trackingId: { $in: trackings } }
        ]
      }).lean(),
      Business.findById(business).select('name codTax').lean(),
      CourierReceipt.findOne({
        business,
        courier: courier._id,
        cprNumber: statement.invoiceNumber
      }).lean(),
      accountByCode(business, CODES.COD_RECEIVABLE),
      accountByCode(business, CODES.DELIVERY_CHARGES),
      accountByCode(business, CODES.RETURN_CHARGES),
      accountByCode(business, CODES.SALES_TAX),
      accountByCode(business, CODES.WHT_RECEIVABLE),
      accountByCode(business, CODES.WITHHOLDING_TAX),
      CourierStatementClaim.findOne({
        provider: 'tcs',
        accountKey,
        invoiceNumber: statement.invoiceNumber
      }).lean()
    ]);
  const codTax = biz?.codTax || {};
  const taxAccount = codTax.registered ? WHT_ASSET : WHT_COST;
  const accounts = { R, DC, RC, SALES_TAX, WHT_ASSET, WHT_COST, taxAccount };

  const entryIds = [
    ...new Set(
      orders
        .flatMap(o => [o.saleEntry, o.courierSettlement, o.courierBooking?.walletChargeEntry])
        .filter(Boolean)
        .map(String)
    )
  ];
  const entries = entryIds.length ? await JournalEntry.find({ _id: { $in: entryIds } }).lean() : [];
  const entryMap = new Map(entries.map(e => [String(e._id), e]));

  // Parcels a courier invoice already recorded are left to the invoice (couriers/settledBy.js).
  const cover = await invoiceCover({ business, courier, orders });

  const ordersByTracking = new Map();
  for (const o of orders) {
    for (const t of trackingsOf(o)) {
      ordersByTracking.set(t, [...(ordersByTracking.get(t) ?? []), o]);
    }
  }
  const earlier = new Map((existing?.rows ?? []).map(r => [`${r.tracking}|${r.part ?? 'cod'}`, r]));
  const reportingDate = parseBusinessDate(statement.reportingDate);
  const invoice = statement.invoiceNumber;

  const planPart = (row, part) => {
    const chargePaisa = chargeOf(row);
    const codRow = isCodRow(row);
    const codWallet = row.codPaisa - row.gstWhPaisa - row.itWhPaisa - row.extraWhPaisa;
    const base = {
      tracking: row.tracking,
      status: row.status,
      part,
      codPaisa: row.codPaisa,
      shippingPaisa: row.shippingPaisa,
      gstPaisa: row.gstWhPaisa + row.itWhPaisa,
      whPaisa: row.gstWhPaisa + row.itWhPaisa,
      extraWhPaisa: row.extraWhPaisa,
      chargePaisa,
      // A row's net is counted once, on its first part.
      netPaisa: part === 'charge' && codRow ? 0 : row.netPaisa,
      lines: [],
      walletChangePaisa: 0
    };
    const wait = (extra, reason) => ({ ...base, ...extra, outcome: 'pending', reason });
    // A courier invoice already recorded this part: nothing is posted for it here, and any difference is shown in words.
    const elsewhere = (extra, inv, figurePaisa) => ({
      ...base,
      ...extra,
      outcome: 'elsewhere',
      reason: elsewhereReason(inv, 'TCS', 'TCS', figurePaisa)
    });

    if (!part) return { ...base, outcome: 'nothing', reason: 'Nothing on this statement' };
    const key = `${row.tracking}|${part}`;
    const done = earlier.get(key);
    if (done?.outcome === 'applied') {
      return { ...base, outcome: 'applied', before: true, case: done.case, order: done.order };
    }
    // A statement added before the charge was a part of its own took the charge inside the COD part.
    const legacy = earlier.get(`${row.tracking}|cod`);
    if (part === 'charge' && codRow && !done && legacy?.outcome === 'applied') {
      return { ...base, outcome: 'applied', before: true, case: 'cod', order: legacy.order };
    }

    const matches = (ordersByTracking.get(row.tracking) ?? []).filter(
      (o, i, all) => all.findIndex(x => String(x._id) === String(o._id)) === i
    );
    if (matches.length === 0) return { ...base, outcome: 'ignored', reason: 'Not this business' };
    if (matches.length > 1) {
      return wait({}, 'Two orders carry this tracking number — fix one of them in Orders');
    }

    const [order] = matches;
    const withOrder = { order: order._id, orderNumber: order.orderNumber };
    const marker = order.courierBooking?.tcsStatement?.[part];
    if (marker === invoice) {
      return { ...base, ...withOrder, outcome: 'applied', before: true, case: 'already' };
    }
    if (marker) {
      return wait(withOrder, `Already taken on TCS statement ${marker}`);
    }

    const lines = [];
    let walletChange = 0;
    const previous = snapshot(order);
    const finish = (kind, extra) => ({
      ...base,
      ...withOrder,
      previous,
      lines,
      outcome: 'applied',
      case: kind,
      walletChangePaisa: walletChange,
      ...extra
    });

    // ── the COD part ───────────────────────────────────────────────────────────────────────────────
    if (part === 'cod') {
      if (!DELIVERED_ONCE.includes(order.status)) {
        return wait(
          withOrder,
          `B Ledger says ${order.status}. Mark #${order.orderNumber} delivered first, then add this statement again.`
        );
      }
      // TCS's own payment figures already put this COD on the wallet: the statement only tops up what differs.
      const apiPaid = Boolean(
        order.courierBooking?.tcsPaid?.cod &&
        entryMap.get(String(order.courierSettlement))?.source?.kind ===
          JOURNAL_SOURCES.COURIER_PAYMENT
      );
      if (!apiPaid && (order.paymentStatus !== PAYMENT_STATUS.UNPAID || order.courierSettlement)) {
        const inv = cover.of(order._id).cod;
        if (inv) {
          return inv.moneyMissing
            ? wait(withOrder, moneyMissingReason(inv))
            : elsewhere(withOrder, inv, codWallet);
        }
        return wait(
          withOrder,
          order.courierBooking?.cprNumber
            ? `Already settled on PostEx receipt ${order.courierBooking.cprNumber}`
            : 'Already recorded as paid by another statement or receipt. Check it in Books, then add this statement again.'
        );
      }
      if (toPaisa(order.codAmount) !== row.codPaisa) {
        return wait(
          withOrder,
          `TCS collected ${money(row.codPaisa)} but the order says ${money(toPaisa(order.codAmount))} — fix the order, then add this statement again.`
        );
      }
      if (apiPaid) {
        const earlier = order.courierBooking.walletPaisa ?? 0;
        const diff = codWallet - earlier;
        const text = `TCS statement against its earlier payment figures · ${row.tracking}`;
        post(lines, wallet?._id ?? null, diff, text);
        post(lines, taxAccount._id, -diff, text);
        walletChange += diff;
        return finish('topup', {
          appPaisa: 0,
          update: () => ({
            $set: {
              'courierBooking.tcsStatement.cod': invoice,
              'courierBooking.walletPaisa': codWallet,
              'courierBooking.settlementDate': reportingDate
            }
          })
        });
      }
      const bookedCharge = bookedChargeOf(order, entryMap, DC);
      const tcsOwnCharge = tcsChargeDone(order);
      if (order.deliveryChargePaisa != null && bookedCharge === 0 && !tcsOwnCharge) {
        return wait(
          withOrder,
          'A courier charge was entered on this order after it was delivered. Undo that charge, then add this statement again.'
        );
      }
      // A charge typed in at delivery and billed by TCS on its own row: that row settles it first (it puts the charge back on R),
      // and this COD row follows on the next add.
      const hasChargeRow = statement.rows.some(
        r => r !== row && r.tracking === row.tracking && partsOf(r).includes('charge')
      );
      if (bookedCharge > 0 && chargePaisa === 0 && !tcsOwnCharge && hasChargeRow) {
        return wait(
          withOrder,
          "Its courier charge is settled by TCS's other row for this parcel first. Add this statement again and this will follow."
        );
      }
      const money_ = codPartPosting({
        order,
        tracking: row.tracking,
        codPaisa: row.codPaisa,
        gstWhPaisa: row.gstWhPaisa,
        itWhPaisa: row.itWhPaisa,
        extraWhPaisa: row.extraWhPaisa,
        chargePaisa,
        codTax,
        entryMap,
        accounts,
        walletId: wallet?._id ?? null,
        courierId: courier._id,
        taxChoice
      });
      lines.push(...money_.lines);
      walletChange += money_.walletPaisa;
      const booked = money_.booked;
      return finish('cod', {
        appPaisa: booked,
        update: (entryId, now) => ({
          $set: {
            paymentStatus: PAYMENT_STATUS.PAID,
            courierSettlement: entryId,
            'courierBooking.tcsStatement.cod': invoice,
            'courierBooking.walletPaisa': codWallet,
            'courierBooking.settlementDate': reportingDate,
            'courierBooking.codSettledAt': now
          }
        })
      });
    }

    // ── a charge: no COD on the row ───────────────────────────────────────────────────────────────────
    const returned = order.status === ORDER_STATUS.RETURNED;
    if (!returned && !DELIVERED_ONCE.includes(order.status)) {
      return wait(
        withOrder,
        'TCS billed its charge before this order was marked delivered or returned. Add this statement again after.'
      );
    }
    const charge = codRow ? chargePaisa : Math.max(0, -row.netPaisa);
    // TCS's own payment figures already put this charge on the wallet: the statement only books the paisa that differ.
    const chargeEntryKind = entryMap.get(String(order.courierBooking?.walletChargeEntry))?.source
      ?.kind;
    if (
      order.courierBooking?.tcsPaid?.charge &&
      chargeEntryKind === JOURNAL_SOURCES.COURIER_PAYMENT
    ) {
      const earlier = order.courierBooking.tcsPaid.chargePaisa ?? 0;
      const diff = charge - earlier;
      const text = `Courier charge difference · ${row.tracking}`;
      post(lines, (returned ? RC : DC)._id, diff, text);
      post(lines, wallet?._id ?? null, -diff, text);
      walletChange -= diff;
      const chargeField = returned ? 'returnChargePaisa' : 'deliveryChargePaisa';
      return finish('chargeDiff', {
        appPaisa: 0,
        update: () => ({
          $set: {
            'courierBooking.tcsStatement.charge': invoice,
            [chargeField]: charge,
            'courierBooking.tcsPaid.chargePaisa': charge
          }
        })
      });
    }
    // A charge a courier invoice already billed is its record — never moved onto the wallet a second time.
    const billed = cover.of(order._id)[returned ? 'return' : 'delivery'];
    const chargeHad = order[returned ? 'returnChargePaisa' : 'deliveryChargePaisa'];
    if (billed && chargeHad != null && !order.courierBooking?.walletChargeEntry) {
      return elsewhere(withOrder, billed, charge);
    }
    const posting = chargePartPosting({
      order,
      tracking: row.tracking,
      chargePaisa: charge,
      returned,
      accounts,
      walletId: wallet?._id ?? null,
      courierId: courier._id
    });
    if (!posting) {
      return wait(withOrder, 'Its charge is already on the courier wallet — nothing to add.');
    }
    lines.push(...posting.lines);
    walletChange += posting.walletChange;
    const { field } = posting;
    return finish(posting.kind, {
      appPaisa: posting.appPaisa,
      update: (entryId, now) => ({
        $set: {
          'courierBooking.tcsStatement.charge': invoice,
          ...(entryId
            ? { 'courierBooking.walletChargeEntry': entryId, 'courierBooking.walletChargedAt': now }
            : {}),
          ...(posting.kind === 'charge'
            ? { [field.paisa]: charge, [field.entry]: entryId }
            : { [field.paisa]: charge })
        }
      })
    });
  };
  const rows = statement.rows.flatMap(row => {
    const parts = partsOf(row);
    return parts.length ? parts.map(part => planPart(row, part)) : [planPart(row, null)];
  });

  // The statement's own charges (notification, TCS's rounding) belong to no parcel — and to one business only.
  const own = existing?.statementChargesEntry
    ? 'mine'
    : claim
      ? String(claim.business) === String(business)
        ? 'mine'
        : 'taken'
      : 'free';
  const noticePaisa = Math.round(statement.totals.notificationPaisa * SALES_TAX_ON_NOTIFICATION);
  const roundingPaisa = statement.totals.statementChargesPaisa - noticePaisa;
  const statementPart = {
    state: own,
    wanted: Boolean(statementCharges) && own === 'free',
    paisa: statement.totals.statementChargesPaisa,
    noticePaisa,
    roundingPaisa,
    lines: []
  };
  statementPart.as = statementChargesAs === 'owed' ? 'owed' : 'cost';
  if (statementPart.wanted && statementPart.as === 'owed') {
    // TCS owes it back: it stays on TCS's account in Khata, tagged to the courier, like PostEx's "owed" lines.
    post(
      statementPart.lines,
      R._id,
      statement.totals.statementChargesPaisa,
      `TCS statement charges, owed back · ${invoice}`,
      courier._id
    );
    post(
      statementPart.lines,
      wallet?._id ?? null,
      -statement.totals.statementChargesPaisa,
      `TCS statement charges · ${invoice}`
    );
  } else if (statementPart.wanted) {
    to_(
      statementPart.lines,
      DC._id,
      noticePaisa,
      `TCS statement charges (notification) · ${invoice}`
    );
    to_(statementPart.lines, DC._id, roundingPaisa, `Rounding by TCS · ${invoice}`);
    post(
      statementPart.lines,
      wallet?._id ?? null,
      -statement.totals.statementChargesPaisa,
      `TCS statement charges · ${invoice}`
    );
  }

  const sum = (pick, list) => list.reduce((s, r) => s + pick(r), 0);
  const willAdd = rows.filter(r => r.outcome === 'applied' && !r.before);
  const summary = {
    netPayablePaisa: statement.totals.netPayablePaisa,
    willAddPaisa:
      sum(r => r.walletChangePaisa, willAdd) -
      (statementPart.wanted ? statement.totals.statementChargesPaisa : 0),
    willAddCount: willAdd.length,
    pendingCount: rows.filter(r => r.outcome === 'pending').length,
    ignoredCount: rows.filter(r => r.outcome === 'ignored').length,
    ignoredNetPaisa: sum(
      r => r.netPaisa,
      rows.filter(r => r.outcome === 'ignored')
    ),
    nothingCount: rows.filter(r => r.outcome === 'nothing').length,
    addedBeforeCount: rows.filter(r => r.before).length,
    elsewhereCount: rows.filter(r => r.outcome === 'elsewhere').length,
    elsewhereNetPaisa: sum(
      r => r.netPaisa,
      rows.filter(r => r.outcome === 'elsewhere')
    ),
    // What taking TCS's extra 2 % tax means for the statement, so the screen can say it.
    extraWhPaisa: statement.totals.extraWhPaisa
  };
  const warnings = [];
  if (summary.elsewhereCount > 0 && summary.willAddCount > 0) {
    warnings.push(
      `${summary.elsewhereCount} part${summary.elsewhereCount === 1 ? ' was' : 's were'} recorded before by a courier invoice; the other ${summary.willAddCount} go into the wallet. If that invoice was this same payout, check those ${summary.willAddCount} before adding.`
    );
  }
  return {
    rows,
    summary,
    statementCharges: statementPart,
    warnings,
    existing,
    reportingDate,
    accountKey,
    accounts: { R, DC, RC }
  };
};

/** `post` for a line list that is not the row's own (the statement's charges). */
const to_ = (lines, account, paisa, label) => post(lines, account, paisa, label);

const refuseUnrelated = (plan, name) => {
  const real = plan.rows.filter(r => r.outcome !== 'nothing');
  if (real.length && real.every(r => r.outcome === 'ignored')) {
    throw new ErrorResponse(
      `None of these parcels are ${name}'s orders in B Ledger — check you chose the right business and courier.`,
      400
    );
  }
};

/** What adding the statement would do. Posts nothing. */
export const previewTcsStatement = async ({ business, courier, statement, ...options }) => {
  const [wallet, biz] = await Promise.all([
    findWallet(business, courier),
    Business.findById(business).select('name').lean()
  ]);
  const plan = await planTcsStatement({ business, courier, statement, wallet, ...options });
  refuseUnrelated(plan, biz?.name ?? 'this business');
  return plan;
};

/**
 * Add the statement to the courier's wallet: one journal entry for everything that can go on now, dated the statement's
 * reporting day; every part tagged with the statement number. Adding the same statement again only finishes the parts that
 * were waiting. Safe against two taps at once (a lock on the statement, each part claimed before anything posts).
 */
export const importTcsStatement = async ({ business, courier, statement, userId, ...options }) => {
  const biz = await Business.findById(business).select('name').lean();
  const accountKey = assertAccount(courier, statement);
  const wallet = await courierWalletFor(business, courier, userId);
  // The first statement fixes which TCS account this courier is for.
  if (!courier.statementAccountKey) {
    await Party.updateOne(
      { _id: courier._id, statementAccountKey: { $exists: false } },
      { $set: { statementAccountKey: accountKey } }
    );
  }

  const invoice = statement.invoiceNumber;
  let doc = await CourierReceipt.findOne({ business, courier: courier._id, cprNumber: invoice });
  if (!doc) {
    try {
      doc = await CourierReceipt.create({
        business,
        courier: courier._id,
        provider: 'tcs',
        cprNumber: invoice,
        cprDate: parseBusinessDate(statement.reportingDate),
        totals: {
          netPaisa: statement.totals.netPayablePaisa,
          codPaisa: statement.totals.codCollectedPaisa,
          whPaisa: statement.totals.whPaisa,
          extraWhPaisa: statement.totals.extraWhPaisa,
          statementChargesPaisa: statement.totals.statementChargesPaisa
        },
        importedBy: userId
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      doc = await CourierReceipt.findOne({ business, courier: courier._id, cprNumber: invoice });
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
  if (!locked) {
    throw new ErrorResponse('This statement is being added right now. Try again in a moment.', 409);
  }

  let claimed = [];
  let entry = null;
  let claimDoc = null;
  try {
    const plan = await planTcsStatement({ business, courier, statement, wallet, ...options });
    refuseUnrelated(plan, biz?.name ?? 'this business');

    const now = new Date();
    // Claim each part first: a parcel changed since the plan, or on another statement, is left out.
    const candidates = plan.rows.filter(r => r.outcome === 'applied' && !r.before);
    const results = await Promise.all(
      candidates.map(r =>
        Order.updateOne(
          { _id: r.order, [`courierBooking.tcsStatement.${r.part}`]: { $exists: false } },
          { $set: { [`courierBooking.tcsStatement.${r.part}`]: invoice } }
        )
      )
    );
    claimed = candidates.filter((_, i) => results[i].modifiedCount === 1);
    for (const r of candidates) {
      if (!claimed.includes(r)) {
        r.outcome = 'pending';
        r.reason = 'Changed while the statement was being added — add it again';
        r.lines = [];
      }
    }

    // The statement's own charges: one business only, whoever takes the claim first.
    let chargesLines = [];
    if (plan.statementCharges.wanted) {
      try {
        claimDoc = await CourierStatementClaim.create({
          provider: 'tcs',
          accountKey,
          invoiceNumber: invoice,
          business
        });
        chargesLines = plan.statementCharges.lines;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        plan.statementCharges.state = 'taken';
        plan.statementCharges.wanted = false;
      }
    }

    const lines = [...claimed.flatMap(r => r.lines), ...chargesLines];
    if (lines.length) {
      const { date, movedFrom } = await openDateFor(business, plan.reportingDate);
      const parcels = `${claimed.length} parcel${claimed.length === 1 ? '' : 's'}`;
      entry = await postEntry({
        business,
        date,
        memo: movedFrom
          ? `TCS statement ${invoice} — ${parcels} — reported ${pakistanDay(movedFrom)}, books locked through ${pakistanDay(new Date(date.getTime() - 1))}`
          : `TCS statement ${invoice} — ${parcels}`,
        source: { kind: JOURNAL_SOURCES.COURIER_RECEIPT, ref: String(doc._id) },
        lines,
        userId
      });
    }
    await Promise.all(
      claimed.map(r => Order.updateOne({ _id: r.order }, r.update(entry?._id, now)))
    );
    if (claimDoc && entry) {
      await CourierStatementClaim.updateOne({ _id: claimDoc._id }, { $set: { entry: entry._id } });
    }

    const saved = plan.rows
      .filter(r => r.part)
      .map(r => ({
        tracking: r.tracking,
        status: r.status,
        part: r.part,
        codPaisa: r.codPaisa,
        shippingPaisa: r.shippingPaisa,
        whPaisa: r.whPaisa,
        extraWhPaisa: r.extraWhPaisa,
        chargePaisa: r.chargePaisa,
        netPaisa: r.netPaisa,
        order: r.order,
        outcome: r.outcome === 'nothing' ? 'ignored' : r.outcome,
        case: r.case,
        reason: r.reason,
        entry: claimed.includes(r) ? entry?._id : undefined,
        previous: claimed.includes(r) ? r.previous : undefined
      }));
    // A part finished by an earlier run keeps its own entry and snapshot.
    const before = new Map(doc.rows.map(r => [`${r.tracking}|${r.part}`, r]));
    for (const r of saved) {
      const old = before.get(`${r.tracking}|${r.part}`);
      if (
        old?.outcome === 'applied' &&
        r.outcome === 'applied' &&
        !claimed.some(c => c.tracking === r.tracking && c.part === r.part)
      ) {
        Object.assign(r, { entry: old.entry, previous: old.previous, case: old.case });
      }
    }
    await CourierReceipt.updateOne(
      { _id: doc._id },
      {
        $set: {
          rows: saved,
          taxChoice: options.taxChoice ?? 'owed',
          ...(claimDoc && entry ? { statementChargesEntry: entry._id } : {})
        },
        ...(entry ? { $push: { entries: entry._id } } : {})
      }
    );
    logger.info(
      { statement: invoice, parts: claimed.length, entry: entry && String(entry._id) },
      'tcs statement added to the courier wallet'
    );
    return { ...plan, entry };
  } catch (err) {
    // Leave nothing half-done: an entry already posted is reversed, every part claimed goes back, the claim is freed.
    if (entry) {
      await reverseEntry(entry._id, {
        userId,
        memo: `TCS statement ${invoice} could not be finished — undone`
      }).catch(undoErr =>
        logger.error({ err: undoErr, entry: String(entry._id) }, 'tcs statement: undo failed')
      );
    }
    await Promise.all(
      claimed.map(r =>
        Order.updateOne(
          { _id: r.order, [`courierBooking.tcsStatement.${r.part}`]: invoice },
          restoreUpdate(r.previous, r.part)
        )
      )
    );
    if (claimDoc) await CourierStatementClaim.deleteOne({ _id: claimDoc._id });
    throw err;
  } finally {
    await CourierReceipt.updateOne({ _id: doc._id }, { $unset: { applyingAt: '' } });
  }
};

/**
 * Called when an entry made from a TCS statement is reversed in the journal: every part that entry settled goes back to
 * exactly what it was, the statement's-charges claim is freed, and the rows wait again.
 */
export const undoTcsStatement = async entryId => {
  const doc = await CourierReceipt.findOne({ entries: entryId, provider: 'tcs' });
  if (!doc) return false;
  const rows = doc.rows.filter(r => String(r.entry) === String(entryId));
  await Promise.all(
    rows
      .filter(r => r.order)
      .map(r => Order.updateOne({ _id: r.order }, restoreUpdate(r.previous, r.part)))
  );
  for (const r of rows) {
    r.outcome = 'pending';
    r.reason = 'Undone — add the statement again to put it back';
    r.entry = undefined;
    r.previous = undefined;
  }
  if (String(doc.statementChargesEntry) === String(entryId)) doc.statementChargesEntry = undefined;
  await CourierStatementClaim.deleteMany({ entry: entryId });
  doc.entries = doc.entries.filter(e => String(e) !== String(entryId));
  doc.markModified('rows');
  await doc.save();
  return true;
};

/**
 * What the screen gets: rupees and only what a person needs — never the journal lines or the undo snapshots.
 */
export const presentTcsPlan = (plan, statement, entry = null) => ({
  provider: 'tcs',
  statement: {
    invoiceNumber: statement.invoiceNumber,
    period: statement.period,
    reportingDate: statement.reportingDate,
    filerStatus: statement.filerStatus,
    netPayable: fromPaisa(statement.totals.netPayablePaisa),
    extraWh: fromPaisa(statement.totals.extraWhPaisa)
  },
  summary: {
    netPayable: fromPaisa(plan.summary.netPayablePaisa),
    willAdd: fromPaisa(plan.summary.willAddPaisa),
    ignoredNet: fromPaisa(plan.summary.ignoredNetPaisa),
    willAddCount: plan.summary.willAddCount,
    pendingCount: plan.summary.pendingCount,
    ignoredCount: plan.summary.ignoredCount,
    nothingCount: plan.summary.nothingCount,
    addedBeforeCount: plan.summary.addedBeforeCount,
    elsewhereCount: plan.summary.elsewhereCount,
    elsewhereNet: fromPaisa(plan.summary.elsewhereNetPaisa)
  },
  statementCharges: {
    state: plan.statementCharges.state,
    as: plan.statementCharges.as,
    amount: fromPaisa(plan.statementCharges.paisa),
    notice: fromPaisa(plan.statementCharges.noticePaisa),
    rounding: fromPaisa(plan.statementCharges.roundingPaisa)
  },
  rows: plan.rows.map(r => ({
    tracking: r.tracking,
    status: r.status,
    part: r.part,
    outcome: r.outcome,
    before: Boolean(r.before),
    case: r.case ?? null,
    // Paid earlier by TCS's own figures; the statement only adds the difference.
    fromApi: r.case === 'topup' || r.case === 'chargeDiff',
    walletChange: fromPaisa(r.walletChangePaisa ?? 0),
    reason: r.reason ?? null,
    orderNumber: r.orderNumber ?? null,
    cod: fromPaisa(r.codPaisa),
    taxKept: fromPaisa(r.whPaisa),
    extraTaxKept: fromPaisa(r.extraWhPaisa),
    charge: fromPaisa(r.chargePaisa),
    net: fromPaisa(r.netPaisa)
  })),
  warnings: plan.warnings,
  entry: entry ? String(entry._id) : null
});
