/**
 * `?brand=none` lists the articles with no brand; `?brand=<id>` is an ordinary filter. "none" is not an id, so it is
 * turned into a filter on the scope `can()` set — after `can()`, before `advancedResults`.
 */
export const brandNone = (req, _res, next) => {
  if (req.query.brand === 'none') {
    // Express 5 re-reads `req.query` from the URL on every access, so deleting a key from it changes nothing; the
    // query is replaced as a whole, the way `validateQuery` does it.
    const rest = { ...req.query };
    delete rest.brand;
    Object.defineProperty(req, 'query', {
      value: rest,
      writable: true,
      configurable: true,
      enumerable: true
    });
    const none = { brand: null };
    req.accessFilter = Object.keys(req.accessFilter).length
      ? { $and: [req.accessFilter, none] }
      : none;
  }
  next();
};
