import mongoose from 'mongoose';
import Brand from '../models/Brand.js';
import Product from '../models/Product.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import { userCan } from '../utils/permissions.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { findOrCreateBrand, brandKey } from '../utils/brands.js';
import { renameBrandOnOpenOrders } from '../utils/orderNames.js';

/**
 * Brands — a business's own list of what it sells under ("Qam Style", "Glow"). They ride on Stock and Orders
 * permissions (backend §6.4b): picking one must not need the whole Stock screen, and a brand is just a name.
 *
 * @route  GET  /api/v1/brands/lookup   (products:read | orders:create | orders:update — names only)
 * @route  GET  /api/v1/brands          (products:read — with article counts)
 * @route  POST /api/v1/brands          (products:create|update | orders:create|update — create or get)
 * @route  PUT  /api/v1/brands/:id      (products:update — rename, hide, show again)
 */

/** Outside your businesses is indistinguishable from not existing (root CLAUDE.md §6). */
const assertBusinessInScope = (req, business) => {
  const allowed = req.accessFilter?.business?.$in;
  if (allowed && !allowed.map(String).includes(String(business))) {
    throw new ErrorResponse('Business not found', 404);
  }
};

export const lookupBrands = asyncHandler(async (req, res) => {
  const { business, search, page, limit, includeHidden } = req.query;
  assertBusinessInScope(req, business);

  const find = { business };
  // Hidden brands are only for tidying them up, which needs Stock edit access.
  if (!(includeHidden === 'true' && userCan(req.user, 'products', 'update'))) find.isActive = true;
  if (search) find.nameKey = { $regex: escapeRegex(brandKey(search)) };

  // One extra row says whether another page exists, without a second count query.
  const found = await Brand.find(find)
    .select('name isActive')
    .sort('name _id')
    .skip((page - 1) * limit)
    .limit(limit + 1)
    .lean();
  const rows = found.slice(0, limit);
  const pagination = found.length > limit ? { next: { page: page + 1, limit } } : {};
  res.status(200).json({ success: true, count: rows.length, pagination, data: rows });
});

export const getBrands = asyncHandler(async (req, res) => {
  const { business, search, status, page, limit } = req.query;
  assertBusinessInScope(req, business);

  const find = { business, isActive: status === 'active' };
  if (search) find.nameKey = { $regex: escapeRegex(brandKey(search)) };

  const [total, found] = await Promise.all([
    Brand.countDocuments(find),
    Brand.find(find)
      .select('name isActive')
      .sort('-createdAt -_id')
      .skip((page - 1) * limit)
      .limit(limit)
      .lean()
  ]);

  // How many articles use each — one aggregation for the page, never a query per brand.
  const counts = found.length
    ? await Product.aggregate([
        {
          $match: {
            business: new mongoose.Types.ObjectId(String(business)),
            brand: { $in: found.map(b => b._id) }
          }
        },
        { $group: { _id: '$brand', articles: { $sum: 1 } } }
      ])
    : [];
  const byBrand = new Map(counts.map(c => [String(c._id), c.articles]));
  const data = found.map(b => ({ ...b, articles: byBrand.get(String(b._id)) ?? 0 }));
  res.status(200).json({
    success: true,
    count: data.length,
    total,
    pagination: page * limit < total ? { next: { page: page + 1, limit } } : {},
    data
  });
});

export const createBrand = asyncHandler(async (req, res) => {
  const { business, name } = req.body;
  const { brand, created } = await findOrCreateBrand(business, name, req.user.id);
  res.status(created ? 201 : 200).json({ success: true, data: brand });
});

export const updateBrand = asyncHandler(async (req, res, next) => {
  const brand = req.resource;
  const { name, isActive } = req.body;
  let renamed = false;

  if (name !== undefined && name !== brand.name) {
    const nameKey = brandKey(name);
    const clash = await Brand.exists({
      business: brand.business,
      nameKey,
      _id: { $ne: brand._id }
    });
    if (clash) {
      return next(new ErrorResponse('This business already has a brand with that name', 400));
    }
    brand.name = name;
    brand.nameKey = nameKey;
    renamed = true;
  }
  if (isActive !== undefined) brand.isActive = isActive;
  brand.updatedBy = req.user.id;
  await brand.save();
  // Orders that have not shipped follow the new name; shipped ones keep what they went out under.
  if (renamed) await renameBrandOnOpenOrders(brand._id, brand.name);
  res.status(200).json({ success: true, data: brand });
});
