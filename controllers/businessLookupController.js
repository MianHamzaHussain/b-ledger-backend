import mongoose from 'mongoose';
import Business from '../models/Business.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import { widestScope } from '../utils/permissions.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { stitchesSizesOf } from '../utils/businessCategories.js';

/**
 * Picking a business is not seeing its settings, so this is its own narrow endpoint (backend §6.4b). It is the
 * deliberate exception to "every route calls can()": any signed-in person picks among their own businesses, and an
 * Admin (or `businesses:read` at scope all) among all of them. `ownBusinessesOnly` fails closed.
 */
export const ownBusinessesOnly = (req, res, next) => {
  if (!req.user) return next(new ErrorResponse('Not authorized to access this route', 401));
  req.businessFilter =
    widestScope(req.user, [['businesses', 'read']]) === 'all'
      ? {}
      : { _id: { $in: req.user.assignedBusinesses ?? [] } };
  next();
};

const PICK_FIELDS = 'name logo brandColor';

/**
 * @desc   Businesses to pick from, by name, five at a time. Nothing until something is typed.
 * @route  GET /api/v1/businesses/lookup?search=&page=&limit=
 */
export const lookupBusinesses = asyncHandler(async (req, res) => {
  const { search, page, limit } = req.query;
  if (!search) return res.status(200).json({ success: true, count: 0, pagination: {}, data: [] });

  const found = await Business.find({
    $and: [req.businessFilter, { name: { $regex: escapeRegex(search), $options: 'i' } }]
  })
    .select(PICK_FIELDS)
    .sort('name _id')
    .skip((page - 1) * limit)
    .limit(limit + 1)
    .lean();
  const rows = found.slice(0, limit);
  const pagination = found.length > limit ? { next: { page: page + 1, limit } } : {};
  res.status(200).json({ success: true, count: rows.length, pagination, data: rows });
});

/**
 * @desc   The one business a person is working in: what the screens read from it
 * @route  GET /api/v1/businesses/lookup/:id
 */
export const lookupBusiness = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const business = mongoose.isValidObjectId(id)
    ? await Business.findOne({ $and: [req.businessFilter, { _id: id }] })
        .select(`${PICK_FIELDS} category categories stitchesSizes`)
        .populate('category categories', 'name variantOptions')
    : null;
  if (!business) return next(new ErrorResponse('Business not found', 404));
  const data = business.toJSON();
  data.stitchesSizes = stitchesSizesOf(business);
  res.status(200).json({ success: true, data });
});
