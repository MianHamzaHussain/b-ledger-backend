import Order from '../../models/Order.js';
import logger from '../logger.js';
import { normalizePhone } from '../phone.js';
import { NOTIFICATION_TYPES, ORDER_STATUS } from '../constants.js';
import { cityMatchKey } from '../cities.js';
import { adapterFor } from './index.js';
import { notify } from '../notify.js';

/**
 * Take over a tracking number a person typed in by hand.
 *
 * Staff often book on the courier's own site and paste the number into the order. To the app that is a text
 * box, so the status check never followed it. This finds those dispatched orders, asks the courier about each
 * number, and — only when it is clearly the same parcel — gives the order the same booking record an in-app
 * booking leaves, so the normal 10-minute check follows it from there (stage, journey, alerts, automatic
 * delivered/returned).
 *
 * Why it is strict: a wrong match would mark the wrong order delivered and post its sale and stock. So the
 * number must be the courier's, on no other order, typed on only one order, with the same amount and (when
 * the courier sends one) the same phone — for TCS, which sends neither, the same city and a fitting booking day. Anything else is left alone, with the reason kept on the order.
 * A number that was not taken over is tried again at most once an hour.
 */
const RETRY_MS = 60 * 60 * 1000;
/** A typed number the courier still does not take over a day after dispatch is worth a person's look. */
const ALERT_AFTER_MS = 24 * 60 * 60 * 1000;
const BATCH = 20;
const PER_RUN = 300;
const ADOPTABLE = new Set(['postex', 'tcs']);
/** TCS books a parcel a day or two either side of the order being taken or sent. */
const BOOKED_BEFORE_DAYS = 1;
const BOOKED_AFTER_DAYS = 3;

const sameMoney = (a, b) => Math.abs(Number(a) - Number(b)) <= 1;

/** Every number on the order ("0311 0007954 / 0333 2294985"), normalised. */
const phonesOf = order =>
  String(order.contactNumber ?? '')
    .split(/[/,;]|\s{2,}/)
    .map(p => normalizePhone(p))
    .filter(Boolean);

/**
 * Is this courier parcel clearly this order's? `parcel` is what the courier answered (null when it does not
 * know the number); `others` is how many other orders already carry the number, and `typedOn` how many
 * dispatched orders were typed with it. Returns `{ ok: true }` or `{ ok: false, reason }` in plain words.
 */
export const judgeParcel = (order, parcel, { others = 0, typedOn = 1 } = {}) => {
  if (!parcel?.trackingNumber)
    return { ok: false, reason: 'The courier does not know this tracking number' };
  if (others > 0) return { ok: false, reason: 'This parcel is already attached to another order' };
  if (typedOn > 1)
    return { ok: false, reason: 'The same tracking number is typed on more than one order' };
  if (
    !sameMoney(parcel.invoicePayment, order.codAmount) &&
    !sameMoney(parcel.invoicePayment, order.total)
  ) {
    return {
      ok: false,
      reason: `The courier's amount (Rs ${parcel.invoicePayment}) is not this order's (Rs ${order.codAmount})`
    };
  }
  const theirs = normalizePhone(parcel.customerPhone);
  if (theirs && !phonesOf(order).includes(theirs)) {
    return { ok: false, reason: 'The courier has a different phone number for this parcel' };
  }
  return { ok: true };
};

const dayNumber = day => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
/** The Pakistan day an instant falls on (UTC+5, no daylight saving). */
const pakistanDayOf = at =>
  new Date(new Date(at).getTime() + 5 * 3_600_000).toISOString().slice(0, 10);

/**
 * The same question for TCS. Its tracking carries no amount or phone, so a typed number is matched on what it does carry:
 * the order number when TCS has it as its reference (an app booking), otherwise **the city it is going to and the day it
 * was booked**. TCS's `shipper` and `consignee` are names and are never read.
 */
export const judgeTcsParcel = (order, parcel, { others = 0, typedOn = 1 } = {}) => {
  if (!parcel?.trackingNumber)
    return { ok: false, reason: 'The courier does not know this tracking number' };
  if (others > 0) return { ok: false, reason: 'This parcel is already attached to another order' };
  if (typedOn > 1)
    return { ok: false, reason: 'The same tracking number is typed on more than one order' };
  if (parcel.orderRefNumber && String(parcel.orderRefNumber).trim() === String(order.orderNumber)) {
    return { ok: true };
  }
  if (
    parcel.destination &&
    order.city &&
    cityMatchKey(parcel.destination) !== cityMatchKey(order.city)
  ) {
    return {
      ok: false,
      reason: `TCS is sending this parcel to ${parcel.destination}, the order is for ${order.city}`
    };
  }
  const orderDay = order.orderDay ?? (order.createdAt ? pakistanDayOf(order.createdAt) : null);
  const sentDay = order.dispatchedAt ? pakistanDayOf(order.dispatchedAt) : orderDay;
  if (parcel.bookedOn && orderDay) {
    const booked = dayNumber(parcel.bookedOn);
    if (
      booked < dayNumber(orderDay) - BOOKED_BEFORE_DAYS ||
      booked > dayNumber(sentDay ?? orderDay) + BOOKED_AFTER_DAYS
    ) {
      return {
        ok: false,
        reason: `TCS booked this parcel on ${parcel.bookedOn}, which does not fit this order (taken ${orderDay})`
      };
    }
  }
  return { ok: true };
};

/** Dispatched orders with a typed-in number and no courier booking, not tried within the hour. */
export const typedOrders = ({ business = null, now = Date.now() } = {}) =>
  Order.find({
    status: ORDER_STATUS.DISPATCHED,
    courier: { $exists: true },
    trackingId: { $exists: true, $nin: ['', null] },
    'courierBooking.trackingNumber': { $exists: false },
    $or: [
      { 'adoptTry.at': { $exists: false } },
      { 'adoptTry.at': { $lt: new Date(now - RETRY_MS) } }
    ],
    ...(business ? { business } : {})
  })
    .sort({ 'adoptTry.at': 1 })
    .limit(PER_RUN);

/**
 * One bell per order and number, a day after dispatch, when the courier still does not take a typed number over.
 * The order is claimed in one conditional write first, so two passes (or two processes) ring once.
 */
export const alertUnknownNumber = async (order, number, courierName, reason, now = Date.now()) => {
  if (!order.dispatchedAt || now - new Date(order.dispatchedAt).getTime() < ALERT_AFTER_MS)
    return false;
  const claimed = await Order.updateOne(
    { _id: order._id, 'adoptTry.alertedNumber': { $ne: number } },
    { $set: { 'adoptTry.alertedAt': new Date(now), 'adoptTry.alertedNumber': number } },
    { timestamps: false }
  );
  if (claimed.modifiedCount !== 1) return false;
  const unknown = /does not know/.test(reason);
  await notify({
    business: order.business,
    type: NOTIFICATION_TYPES.COURIER_ISSUE,
    title: `Check the tracking number on #${order.orderNumber}`,
    body: unknown
      ? `${courierName ?? 'The courier'} does not know ${number}. Check the number, or whether it went with another courier.`
      : `${number}: ${reason}`,
    link: `/orders/${order._id}`
  });
  return true;
};

/** `unknown` when the courier does not have the number at all; `mismatch` when it is another parcel. */
const stateOf = verdict => (/does not know/.test(verdict.reason) ? 'unknown' : 'mismatch');

/** How many other orders already carry each of these numbers as a followed parcel. */
const takenBy = async (numbers, exceptIds) => {
  const taken = await Order.find({
    'courierBooking.trackingNumber': { $in: numbers },
    _id: { $nin: exceptIds }
  }).select('courierBooking.trackingNumber');
  const counts = new Map();
  for (const t of taken) {
    const n = t.courierBooking.trackingNumber;
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  return counts;
};

const judgeFor = provider => (provider === 'tcs' ? judgeTcsParcel : judgeParcel);

/** A courier that hangs must not hang a person's screen. */
const CHECK_TIMEOUT_MS = 8000;
const withTimeout = (promise, ms = CHECK_TIMEOUT_MS) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The courier did not answer')), ms);
    })
  ]).finally(() => clearTimeout(timer));
};

/** How many dispatched orders have this number typed, this one included. */
const typedOnCount = async (order, courierId, number) =>
  1 +
  (await Order.countDocuments({
    _id: { $ne: order._id },
    courier: courierId,
    status: ORDER_STATUS.DISPATCHED,
    trackingId: number,
    'courierBooking.trackingNumber': { $exists: false }
  }));

/**
 * The verdict for one number, **without writing anything** — asked before an order is saved.
 * `{ state: 'found' | 'unknown' | 'mismatch', reason? }`; throws when the courier does not answer.
 */
export const judgeNumber = async (order, number, { api, provider, courierId }) => {
  const rows = await withTimeout(api.trackBulk([number]));
  const parcel = rows.find(r => r.found !== false && r.trackingNumber === number);
  const taken = await takenBy([number], [order._id]);
  const verdict = judgeFor(provider)(order, parcel, {
    others: taken.get(number) ?? 0,
    typedOn: await typedOnCount(order, courierId, number)
  });
  return verdict.ok ? { state: 'found' } : { state: stateOf(verdict), reason: verdict.reason };
};

/**
 * Judge a group of dispatched orders against what the courier answered and act on it: follow the parcel,
 * or keep the reason on the order (and ring once, a day after dispatch). One result per order.
 */
const judgeAndAdopt = async (group, rows, { provider, party, typed }) => {
  const numberOf = o => o.trackingId.trim();
  const parcels = new Map(rows.filter(r => r.found !== false).map(r => [r.trackingNumber, r]));
  const takenCount = await takenBy(
    group.map(numberOf),
    group.map(o => o._id)
  );

  const results = [];
  for (const o of group) {
    const number = numberOf(o);
    const verdict = judgeFor(provider)(o, parcels.get(number), {
      others: takenCount.get(number) ?? 0,
      typedOn: typed.get(number)
    });
    if (!verdict.ok) {
      // Two fields, not the whole object: the alert's own stamp must survive the hourly retry.
      await Order.updateOne(
        { _id: o._id },
        { $set: { 'adoptTry.at': new Date(), 'adoptTry.reason': verdict.reason } },
        { timestamps: false }
      );
      await alertUnknownNumber(o, number, party?.name, verdict.reason);
      results.push({ order: o, state: stateOf(verdict), reason: verdict.reason });
      continue;
    }
    const parcel = parcels.get(number);
    // The condition keeps two passes (or a person booking at the same moment) from both writing.
    const done = await Order.updateOne(
      {
        _id: o._id,
        status: ORDER_STATUS.DISPATCHED,
        'courierBooking.trackingNumber': { $exists: false }
      },
      {
        $set: {
          courierBooking: {
            provider,
            trackingNumber: number,
            bookedAt: o.dispatchedAt ?? new Date(),
            courierStatus: parcel.status,
            courierStatusAt: new Date()
          },
          attemptsTracked: true
        },
        // The courier's own stage takes over from a person's "coming back" mark.
        $unset: { adoptTry: 1, comingBack: 1 },
        $push: {
          activity: {
            kind: 'booking',
            text: 'Found this parcel at the courier and started following it',
            to: number,
            at: new Date(),
            system: true
          }
        }
      },
      { timestamps: false }
    );
    results.push({ order: o, state: done.modifiedCount ? 'followed' : 'taken-meanwhile' });
  }
  return results;
};

/** The service's name as the screen says it. */
export const serviceName = provider => (provider === 'tcs' ? 'TCS' : 'PostEx');

/**
 * The courier's connection for a typed-number check, or why there is none to ask
 * (hand-tracked, not connected, another service, or following typed numbers switched off).
 */
export const checkableCourier = async courierId => {
  try {
    const found = await adapterFor(courierId, { requireEnabled: false });
    if (!ADOPTABLE.has(found.provider)) return { why: 'This courier is tracked by hand' };
    if (found.party.integration?.adoptTyped === false) {
      return { why: 'Following typed tracking numbers is switched off for this courier' };
    }
    return found;
  } catch {
    return { why: 'This courier is tracked by hand' };
  }
};

/**
 * Follow a saved order's typed number right now instead of waiting for the next pass.
 * Never throws for the courier: no answer is `not-checked` and nothing is written.
 */
export const checkTypedNow = async orderId => {
  const order = await Order.findById(orderId);
  const notChecked = why => ({ state: 'not-checked', why });
  if (!order || order.status !== ORDER_STATUS.DISPATCHED || !order.courier) {
    return notChecked('Only a dispatched courier parcel is checked');
  }
  const number = order.trackingId?.trim();
  if (!number) return notChecked('There is no tracking number');
  if (order.courierBooking?.trackingNumber) return notChecked('This parcel is already followed');
  const link = await checkableCourier(order.courier);
  if (link.why) return notChecked(link.why);

  let rows;
  try {
    rows = await withTimeout(link.api.trackBulk([number]));
  } catch {
    return notChecked(
      `${serviceName(link.provider)} did not answer. It will be checked again within 10 minutes.`
    );
  }
  const typed = new Map([[number, await typedOnCount(order, order.courier, number)]]);
  const [result] = await judgeAndAdopt([order], rows, { ...link, typed });
  if (result.state === 'taken-meanwhile') return { state: 'followed' };
  return { state: result.state, ...(result.reason ? { reason: result.reason } : {}) };
};

/**
 * One pass: take over every typed number that is clearly the courier's parcel. Returns the tally.
 */
export const adoptTypedParcels = async ({ business = null } = {}) => {
  const tally = { checked: 0, adopted: 0, skipped: 0, errors: 0 };
  const orders = await typedOrders({ business });

  const byCourier = new Map();
  for (const o of orders) {
    const key = String(o.courier);
    if (!byCourier.has(key)) byCourier.set(key, []);
    byCourier.get(key).push(o);
  }

  for (const [courierId, list] of byCourier) {
    let api;
    let provider;
    let party;
    try {
      ({ api, provider, party } = await adapterFor(courierId, { requireEnabled: false }));
      if (party.integration?.adoptTyped === false) continue;
    } catch {
      continue; // not a connected courier: its typed numbers are for a person to follow
    }
    if (!ADOPTABLE.has(provider)) continue;

    const numberOf = o => o.trackingId.trim();
    const typed = new Map();
    for (const o of list) typed.set(numberOf(o), (typed.get(numberOf(o)) ?? 0) + 1);

    for (let i = 0; i < list.length; i += BATCH) {
      const group = list.slice(i, i + BATCH);
      const numbers = [...new Set(group.map(numberOf))];
      let rows;
      try {
        rows = await api.trackBulk(numbers);
      } catch (err) {
        // Not tried: a courier that could not be reached is not a reason to give up on a number for an hour.
        tally.errors += group.length;
        logger.warn({ err: err.message }, 'typed tracking numbers not checked');
        continue;
      }
      for (const result of await judgeAndAdopt(group, rows, { provider, party, typed })) {
        tally.checked += 1;
        if (result.state === 'followed') tally.adopted += 1;
        else if (result.state !== 'taken-meanwhile') tally.skipped += 1;
      }
    }
  }
  return tally;
};
