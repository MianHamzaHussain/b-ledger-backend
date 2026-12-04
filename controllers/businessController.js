import Business from '../models/Business.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import { gettingStarted } from '../utils/gettingStarted.js';
import { createCrudHandlers } from '../utils/crudController.js';
import { blockRemovedCategoriesInUse, stitchesSizesOf } from '../utils/businessCategories.js';

/**
 * Businesses — standard CRUD.
 *
 * Reads are scoped: a user whose `businesses` permission has scope `own` sees
 * only their `assignedBusinesses`. Enforced by `can()` + `loadScoped` in the
 * route chain, not here. Category is populated so the client can render its
 * name without a second request.
 *
 * @route  GET    /api/v1/businesses      (businesses:read — scoped)
 * @route  GET    /api/v1/businesses/:id  (businesses:read — scoped)
 * @route  POST   /api/v1/businesses      (businesses:create)
 * @route  PUT    /api/v1/businesses/:id  (businesses:update — scoped)
 * @route  DELETE /api/v1/businesses/:id  (businesses:delete — scoped)
 */
// variantOptions so the product form can offer the category's variant menu.
const BUSINESS_POPULATE = [
  { path: 'category', select: 'name status variantOptions' },
  { path: 'categories', select: 'name status variantOptions' }
];
const handlers = createCrudHandlers({ model: Business, populate: BUSINESS_POPULATE });

export const { getAll: getBusinesses, create: createBusiness, remove: deleteBusiness } = handlers;

/**
 * @desc   Update a business. A category an article is still in can not be taken away.
 * @route  PUT /api/v1/businesses/:id  (businesses:update — scoped)
 */
export const updateBusiness = asyncHandler(async (req, res, next) => {
  if (Array.isArray(req.body.categories)) {
    const blocked = await blockRemovedCategoriesInUse(req.resource, req.body.categories);
    if (blocked) return next(blocked);
  }
  return handlers.update(req, res, next);
});

/**
 * @desc   The getting-started checklist for a business — each step's done flag.
 * @route  GET /api/v1/businesses/:id/getting-started  (businesses:read — scoped)
 */
export const getGettingStarted = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await gettingStarted(req.resource._id) });
});

/**
 * @desc   One business, with `stitchesSizes` resolved (the business's own choice, else worked out from its categories)
 *         so the production form never repeats the rule.
 * @route  GET /api/v1/businesses/:id  (businesses:read — scoped)
 */
export const getBusiness = asyncHandler(async (req, res) => {
  await req.resource.populate(BUSINESS_POPULATE);
  const data = req.resource.toJSON();
  data.stitchesSizes = stitchesSizesOf(req.resource);
  res.status(200).json({ success: true, data });
});
