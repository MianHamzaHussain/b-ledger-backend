/**
 * `?brand=none` lists the articles with no brand; `?brand=<id>` is an ordinary filter. "none" is not an id, so it is
 * turned into a filter on the scope `can()` set — after `can()`, before `advancedResults`.
 */
export const brandNone = (req, _res, next) => {
  if (req.query.brand === 'none') {
    delete req.query.brand;
    const none = { brand: null };
    req.accessFilter = Object.keys(req.accessFilter).length
      ? { $and: [req.accessFilter, none] }
      : none;
  }
  next();
};
