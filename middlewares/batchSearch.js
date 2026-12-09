import mongoose from 'mongoose';
import Product from '../models/Product.js';
import asyncHandler from './asyncHandler.js';
import { escapeRegex } from '../utils/escapeRegex.js';

const MAX_SEARCH = 60;
/** More matching articles than this and the person should type more — the list is never the whole catalogue. */
const MAX_ARTICLES = 500;

/**
 * `?search=` on the batch list: the article's name or article number (any part, any case) or the batch number (12, #12 and
 * 0012 all find 0012). The list's own search can not look inside a populated article, so the text is turned into a filter on
 * the scope `can()` set — after `can()`, before `advancedResults`. The article lookup uses that same scope (production and
 * products both scope by business), so a search never reaches another business's articles.
 */
export const batchSearch = asyncHandler(async (req, _res, next) => {
  const text = String(req.query.search ?? '')
    .trim()
    .slice(0, MAX_SEARCH);
  if (req.query.search === undefined) return next();

  // Express 5 re-reads `req.query` from the URL on every access, so the query is replaced as a whole (see `brandNone`);
  // without this `advancedResults` would search on the text again.
  const rest = { ...req.query };
  delete rest.search;
  Object.defineProperty(req, 'query', {
    value: rest,
    writable: true,
    configurable: true,
    enumerable: true
  });
  if (!text) return next();

  const pattern = new RegExp(escapeRegex(text), 'i');
  const business = req.query.business;
  const inScope = [req.accessFilter];
  if (business !== undefined) {
    // A made-up id must find nothing, never a 500.
    inScope.push({ business: mongoose.isValidObjectId(business) ? business : null });
  }
  const articles = await Product.find({
    $and: [...inScope, { $or: [{ name: pattern }, { articleNumber: pattern }] }]
  })
    .select('_id')
    .limit(MAX_ARTICLES)
    .lean();

  const or = [{ product: { $in: articles.map(p => p._id) } }];
  const digits = text.replace(/^#/, '');
  if (/^\d{1,8}$/.test(digits)) or.push({ batchNumber: digits.padStart(4, '0') });

  req.accessFilter = { $and: [req.accessFilter, { $or: or }] };
  next();
});
