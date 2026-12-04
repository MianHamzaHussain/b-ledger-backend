/**
 * The Mongo filter a list endpoint builds from its query string and the caller's scope.
 * Shared by `advancedResults` (the list) and any route that must walk the *same* filtered
 * list, such as the order page's previous / next lookup, so the two can never disagree.
 */
export const buildListFilter = (query, accessFilter, searchFields = ['name']) => {
  // Copy the query
  const reqQuery = { ...query };

  // Fields that shape the result but are not filters
  const removeFields = ['select', 'sort', 'page', 'limit', 'search'];
  removeFields.forEach(param => delete reqQuery[param]);

  // Strip Mongo operators supplied by the client. Express' qs parser turns
  // ?role[$ne]=admin into a real { $ne: ... } object, which would otherwise
  // reach find() as an operator. Only the bracket syntax handled below
  // (?age[gte]=20) is allowed to become an operator.
  const stripOperators = obj => {
    for (const key of Object.keys(obj)) {
      if (key.startsWith('$')) {
        delete obj[key];
      } else if (obj[key] && typeof obj[key] === 'object') {
        stripOperators(obj[key]);
      }
    }
  };
  stripOperators(reqQuery);

  // Generic search
  if (query.search) {
    // Escape regex metacharacters — user input is a literal, not a pattern.
    // Unescaped, "(((" is a syntax error and ".*.*.*" is a ReDoS vector.
    const escaped = String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchRegex = { $regex: escaped, $options: 'i' };

    if (searchFields.length > 1) {
      reqQuery.$or = searchFields.map(field => ({ [field]: searchRegex }));
    } else {
      reqQuery[searchFields[0]] = searchRegex;
    }
  }

  // Standardize query keys: un-flatten 'field[op]' -> { field: { op: value } }
  Object.keys(reqQuery).forEach(key => {
    const match = key.match(/^(\w+)\[(\w+)\]$/);
    if (match) {
      const field = match[1];
      const operator = match[2];
      if (!reqQuery[field] || typeof reqQuery[field] !== 'object') {
        reqQuery[field] = {};
      }
      reqQuery[field][operator] = reqQuery[key];
      delete reqQuery[key];
    }
  });

  let queryStr = JSON.stringify(reqQuery);

  // Create operators ($gt, $gte, etc)
  // Note: Date strings (e.g., '2025-12-19') are treated as UTC 00:00 by Mongoose/MongoDB.
  queryStr = queryStr.replace(/\b(gt|gte|lt|lte|in)\b/g, match => `$${match}`);

  // Merge the scope filter set by can(). $and rather than spread: the scope
  // fragment can contain the same keys as the user's query (notably _id),
  // and a spread would let the client's value silently win.
  let queryObj = JSON.parse(queryStr);

  if (Object.keys(accessFilter).length) {
    queryObj = { $and: [queryObj, accessFilter] };
  }

  return queryObj;
};
