import Product from '../models/Product.js';
import Business from '../models/Business.js';
import { renameOnOpenOrders } from '../utils/orderNames.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import { createCrudHandlers } from '../utils/crudController.js';
import { assertBrandOf } from '../utils/brands.js';

/**
 * Products — CRUD, with a custom update.
 *
 * Reads are scoped by business (a user with `products` scope 'own' sees only
 * their assigned businesses' stock), enforced by `can()` + `loadScoped` in the
 * route chain. Writes into an unassigned business are blocked by
 * `restrictBusinessToScope` on the routes.
 *
 * Article number generation, per-SKU barcode generation and variant validation
 * live in the model's hooks. The category is chosen from the business's own and
 * checked by the model; left out, it is the business's first.
 *
 * @route  GET    /api/v1/products      (products:read — scoped)
 * @route  GET    /api/v1/products/:id  (products:read — scoped)
 * @route  POST   /api/v1/products      (products:create)
 * @route  PUT    /api/v1/products/:id  (products:update — scoped)
 * @route  DELETE /api/v1/products/:id  (products:delete — scoped)
 */
const handlers = createCrudHandlers({
  model: Product,
  populate: [
    { path: 'category', select: 'name status' },
    { path: 'brand', select: 'name isActive' }
  ]
});

export const { getAll: getProducts, getOne: getProduct, remove: deleteProduct } = handlers;

/**
 * @desc   Create a product. An article that does not say whether to keep selling
 *         when out of stock starts from its business's default.
 * @route  POST /api/v1/products  (products:create)
 */
export const createProduct = asyncHandler(async (req, res, next) => {
  // A brand must be one of this business's; `null` (or left out) means no brand.
  if (req.body.brand) await assertBrandOf(req.body.business, req.body.brand);
  else delete req.body.brand;
  if (req.body.allowOversell === undefined && req.body.business) {
    const business = await Business.findById(req.body.business, 'defaultAllowOversell').lean();
    req.body.allowOversell = Boolean(business?.defaultAllowOversell);
  }
  return handlers.create(req, res, next);
});

/**
 * @desc   Update a product. The form owns the name, threshold and each variant's
 *         LABEL and SALE PRICE only — a variant's cost and stock belong to
 *         Production (moving-averaged on batch close) and to the order flow
 *         (reserved/restored), so existing variants keep those untouched. New
 *         variants start at cost 0 / stock 0 until their first batch.
 * @route  PUT /api/v1/products/:id  (products:update — scoped)
 */
export const updateProduct = asyncHandler(async (req, res) => {
  const product = req.resource;
  const { name, lowStockThreshold, status, variants, allowOversell, category, brand } = req.body;

  const renamed = name != null && name !== product.name;
  if (name != null) product.name = name;
  if (lowStockThreshold != null) product.lowStockThreshold = lowStockThreshold;
  if (status != null) product.status = status;
  if (category != null) product.category = category; // the model checks it is the business's
  if (typeof allowOversell === 'boolean') product.allowOversell = allowOversell;
  // Left out = unchanged; `null` clears it; an id must be one of this business's brands.
  if (brand === null) product.brand = undefined;
  else if (brand !== undefined) {
    await assertBrandOf(product.business, brand, {
      allowHidden: String(product.brand) === String(brand)
    });
    product.brand = brand;
  }

  if (Array.isArray(variants)) {
    const byId = new Map(product.variants.map(v => [String(v._id), v]));
    product.variants = variants.map(incoming => {
      const existing = incoming._id ? byId.get(String(incoming._id)) : null;
      if (existing) {
        return {
          _id: existing._id,
          label: incoming.label ?? existing.label,
          salePrice: incoming.salePrice != null ? incoming.salePrice : existing.salePrice,
          // `false` switches this size off "keep selling"; anything else follows the article.
          allowOversell: incoming.allowOversell === false ? false : undefined,
          // Preserved from the DB — never taken from the form.
          costPrice: existing.costPrice,
          stock: existing.stock,
          // Held for open orders — written by the order flow only, so an edit must carry it or wipe it.
          reserved: existing.reserved,
          barcode: existing.barcode
        };
      }
      return {
        label: incoming.label,
        salePrice: incoming.salePrice,
        allowOversell: incoming.allowOversell === false ? false : undefined,
        costPrice: 0,
        stock: 0
      };
    });
  }

  product.updatedBy = req.user.id;
  await product.save();
  // Orders that have not shipped follow the new name; shipped ones keep what they sold under.
  if (renamed) await renameOnOpenOrders(product._id, product.name);
  res.status(200).json({
    success: true,
    data: await product.populate([
      { path: 'category', select: 'name status' },
      { path: 'brand', select: 'name isActive' }
    ])
  });
});
