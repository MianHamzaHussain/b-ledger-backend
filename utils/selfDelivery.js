import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import ErrorResponse from './errorResponse.js';
import { postDeliveryCharge, postOrderRemittance } from './orderPosting.js';
import { rupees } from './orderActivity.js';
import { toPaisa } from './money.js';

/**
 * The trip cost of a parcel we took ourselves (backend CLAUDE §10.8): petrol and the rider, paid from a money account.
 * It may be left open at Delivered and added when the order is marked paid, and corrected afterwards.
 */

/** Above this a trip cost needs a second yes. */
export const LARGE_TRIP_COST = 20000;

/** Tests replace `postRemittance` to make the payment fail after the trip cost is posted. */
export const selfDeliveryDeps = { postRemittance: postOrderRemittance };

/** Stops the customer's balance being typed into the trip cost box (order #0642), unless it is confirmed. */
export const assertTripCostSane = (order, amount, confirmed) => {
  if (confirmed || !(amount > 0)) return;
  if (order.codAmount > 0 && amount >= order.codAmount) {
    throw new ErrorResponse(
      `${rupees(amount)} as the trip cost? That is what the customer owes. Put it under 'collected' instead — or confirm it really cost that.`,
      400
    );
  }
  if (amount > LARGE_TRIP_COST) {
    throw new ErrorResponse(
      `${rupees(amount)} as the trip cost? Check the amount — or confirm it really cost that.`,
      400
    );
  }
};

/** Books the trip cost and records it on the order (the caller saves). 0 means "it cost nothing". */
export const postTripCost = async (order, amount, account, note, userId) => {
  const entry = await postDeliveryCharge(order, amount, userId, { account, note });
  order.deliveryChargePaisa = toPaisa(amount);
  order.deliveryChargeEntry = entry?._id;
  return entry;
};

/** The live trip-cost entry, including one posted before the order kept its id. */
export const findTripCostEntry = async order => {
  const found = await JournalEntry.find({
    business: order.business,
    'source.ref': String(order._id),
    memo: /^Delivery charge — order/
  }).select('_id');
  const reversed = new Set(
    (
      await JournalEntry.find({ reversalOf: { $in: found.map(e => e._id) } }).select('reversalOf')
    ).map(e => String(e.reversalOf))
  );
  return found.find(e => !reversed.has(String(e._id))) ?? null;
};

const nameOf = async id =>
  id ? ((await Account.findById(id).select('name').lean())?.name ?? null) : null;

/**
 * Where a self delivery's money went, in names, read from the books so it is right for older orders too: the trip cost and the
 * account that paid it (null while not recorded), and the account the customer's money went into (null while not collected).
 */
export const selfMoneyView = async order => {
  const tripEntry = await findTripCostEntry(order);
  const trip = tripEntry ? await JournalEntry.findById(tripEntry._id).select('lines').lean() : null;
  const tripFromLine = trip?.lines.find(l => l.creditPaisa > 0);

  let intoId = order.selfCollectAccount;
  if (!intoId && order.paymentEntry) {
    const paid = await JournalEntry.findById(order.paymentEntry).select('lines').lean();
    intoId = paid?.lines.find(l => l.debitPaisa > 0)?.account;
  }
  return {
    tripCost: order.deliveryChargePaisa == null ? null : order.deliveryChargePaisa / 100,
    tripPaidFrom: await nameOf(tripFromLine?.account),
    moneyWentInto: await nameOf(intoId)
  };
};
