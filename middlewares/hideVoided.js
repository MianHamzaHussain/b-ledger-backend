/**
 * The orders list leaves out orders that were taken back (voided) unless that is what is asked for (`?status=voided`):
 * they never happened, so they must not crowd the screen or its counts. The detail page still opens one by its id.
 * It narrows the scope filter `can()` set, so it must run after `can()` and before `advancedResults`.
 */
export const hideVoided = (req, _res, next) => {
  if (req.query.status !== 'voided') {
    const hide = { status: { $ne: 'voided' } };
    req.accessFilter = Object.keys(req.accessFilter).length
      ? { $and: [req.accessFilter, hide] }
      : hide;
  }
  next();
};
