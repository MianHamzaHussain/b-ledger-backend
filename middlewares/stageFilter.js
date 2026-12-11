/**
 * `?stage=returning` on the Orders list (and on the previous / next walk, so the arrows follow the same list): the parcels on
 * their way back — the courier's own stage says so, or a person marked a hand-tracked parcel "coming back". One filter for both
 * kinds. It narrows the scope `can()` set, so it runs after `can()` and before `advancedResults`.
 *
 * Express 5 re-reads `req.query` from the URL on every access, so it is replaced as a whole (as `batchSearch` does); left in, the
 * list would treat `stage` as a field to match. Any other `stage` value is simply dropped. The older `courierBooking.phase=returning`
 * an app from before this still works; it just misses hand-marked parcels.
 */
export const stageFilter = (req, _res, next) => {
  if (req.query.stage === undefined) return next();

  const { stage, ...rest } = req.query;
  Object.defineProperty(req, 'query', {
    value: rest,
    writable: true,
    configurable: true,
    enumerable: true
  });

  if (stage === 'returning') {
    const narrow = {
      status: 'dispatched',
      $or: [{ 'courierBooking.phase': 'returning' }, { 'comingBack.at': { $exists: true } }]
    };
    req.accessFilter = Object.keys(req.accessFilter ?? {}).length
      ? { $and: [req.accessFilter, narrow] }
      : narrow;
  }
  next();
};
