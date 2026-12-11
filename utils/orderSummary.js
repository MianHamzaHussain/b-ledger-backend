import mongoose from 'mongoose';
import Order from '../models/Order.js';
import { BEFORE_DISPATCH } from './constants.js';
import { pakistanDay, startOfPakistanDay, endOfPakistanDay } from './pakistanDay.js';

/**
 * The small "how is today going" numbers on the Orders screen, in one round trip.
 *
 * "Today" is the Pakistan day, worked out here so a phone with the wrong clock or zone can not
 * skew it. Dispatched / delivered count the day the event happened (an order sent and delivered
 * today counts in both); `byStatus` is every order's CURRENT status across all dates, so old
 * forgotten pending orders can not hide.
 */
export const orderSummary = async (business, now = new Date()) => {
  const day = pakistanDay(now);
  const today = { $gte: startOfPakistanDay(day), $lte: endOfPakistanDay(day) };
  // A voided order never happened — it counts nowhere (the statuses asked for below leave it out by themselves).
  const scope = {
    business: new mongoose.Types.ObjectId(String(business)),
    status: { $ne: 'voided' }
  };

  const [
    createdToday,
    dispatchedToday,
    deliveredToday,
    dueNow,
    courierReady,
    needsAttention,
    citiesOpen,
    grouped,
    returning,
    phases
  ] = await Promise.all([
    Order.countDocuments({ ...scope, createdAt: today }),
    Order.countDocuments({ ...scope, dispatchedAt: today }),
    Order.countDocuments({ ...scope, deliveredAt: today }),
    // Booked orders whose day has come (or gone) — what the daily alert is about.
    Order.countDocuments({ ...scope, status: 'booked', bookedFor: { $lte: day } }),
    // Parcels the courier says are delivered / returned, waiting for one tap to confirm.
    Order.countDocuments({
      ...scope,
      status: 'dispatched',
      'courierBooking.confirmable': { $exists: true }
    }),
    // A failed delivery try, or the courier holding the parcel for review.
    Order.countDocuments({
      ...scope,
      status: 'dispatched',
      'courierBooking.needsAttention': true
    }),
    // Orders the courier refused only for their city, which it now serves: ready to book in one tap.
    Order.countDocuments({
      ...scope,
      status: { $in: BEFORE_DISPATCH },
      'awaitingCity.openedAt': { $exists: true }
    }),
    Order.aggregate([{ $match: scope }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    // Where the parcels that are out with a courier are, by stage — the tiles and the stage filter read this.
    Order.countDocuments({
      ...scope,
      status: 'dispatched',
      $or: [{ 'courierBooking.phase': 'returning' }, { 'comingBack.at': { $exists: true } }]
    }),
    Order.aggregate([
      { $match: { ...scope, status: 'dispatched', 'courierBooking.phase': { $exists: true } } },
      { $group: { _id: '$courierBooking.phase', count: { $sum: 1 } } }
    ])
  ]);

  const byStatus = Object.fromEntries(grouped.map(g => [g._id, g.count]));
  const byPhase = Object.fromEntries(phases.map(g => [g._id, g.count]));
  return {
    createdToday,
    dispatchedToday,
    deliveredToday,
    dueNow,
    courierReady,
    needsAttention,
    citiesOpen,
    byPhase,
    // The courier says it is coming back, or a person marked a hand-tracked parcel — counted once each.
    returning,
    onRoute: byPhase['on-route'] ?? 0,
    created: byStatus.created ?? 0,
    pending: byStatus.pending ?? 0,
    byStatus
  };
};
