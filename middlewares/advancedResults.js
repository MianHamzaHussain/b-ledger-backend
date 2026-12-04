import { buildListFilter } from '../utils/listFilter.js';

/**
 * `defaultSelect` is the lean list projection: a space-separated field list a
 * route declares so the list endpoint returns only what its cards render, never
 * the full document (the detail-by-id endpoint is where everything lives). A
 * client `?select=` still overrides it for the rare bespoke need.
 *
 * `defaultSort` applies only when the client sends no `?sort=`. A list whose order must be
 * total (so paging and previous / next agree) names a tie-breaker, e.g. '-createdAt -_id'.
 */
const advancedResults =
  (model, populate, searchFields = ['name'], defaultSelect = null, defaultSort = '-createdAt') =>
  async (req, res, next) => {
    let query;

    // FAIL CLOSED: req.accessFilter is set only by can(). If it is undefined,
    // this route never declared a permission — serving it would leak every row.
    // This is the safety net for the classic "someone forgot the guard" bug.
    if (!req.accessFilter) {
      return next(
        new Error(
          `advancedResults on ${model.modelName} ran without a permission check — ` +
            `add can('<resource>', 'read') before it in the route chain`
        )
      );
    }

    const queryObj = buildListFilter(req.query, req.accessFilter, searchFields);

    // Finding resource
    query = model.find(queryObj);

    // Select Fields — an explicit client select wins; otherwise fall back to the
    // route's lean list projection so lists never ship full documents.
    const selectFields = req.query.select ? req.query.select.split(',').join(' ') : defaultSelect;
    if (selectFields) {
      query = query.select(selectFields);
    }

    // Sort
    if (req.query.sort) {
      const sortBy = req.query.sort.split(',').join(' ');
      query = query.sort(sortBy);
    } else {
      query = query.sort(defaultSort);
    }

    // Pagination
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 25;
    const startIndex = (page - 1) * limit;
    const endIndex = page * limit;
    const total = await model.countDocuments(queryObj);

    query = query.skip(startIndex).limit(limit);

    if (populate) {
      query = query.populate(populate);
    }

    // Executing query
    const results = await query;

    // Pagination result
    const pagination = {};

    if (endIndex < total) {
      pagination.next = {
        page: page + 1,
        limit
      };
    }

    if (startIndex > 0) {
      pagination.prev = {
        page: page - 1,
        limit
      };
    }

    res.advancedResults = {
      success: true,
      count: results.length,
      total, // Total documents matching query
      pagination,
      data: results
    };

    next();
  };

export default advancedResults;
