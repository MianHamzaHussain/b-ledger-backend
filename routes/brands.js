import express from 'express';
import { protect } from '../middlewares/auth.js';
import { can, canAny, loadScoped, restrictBusinessToScope } from '../middlewares/permissions.js';
import { validate, validateQuery } from '../middlewares/validate.js';
import Brand from '../models/Brand.js';
import {
  brandCreateSchema,
  brandUpdateSchema,
  brandLookupQuerySchema,
  brandListQuerySchema
} from '../schemas/brands.js';
import {
  lookupBrands,
  getBrands,
  createBrand,
  updateBrand
} from '../controllers/brandController.js';

const router = express.Router();

router.use(protect);

/**
 * @swagger
 * /brands/lookup:
 *   get:
 *     summary: Find a brand to attach to an article or an order line (names only)
 *     description: >
 *       Allowed with stock read access, or the right to take / change orders — picking a brand does not need the
 *       whole Stock screen. Five at a time; type first. Hidden brands only with `includeHidden=true` and stock edit access.
 *     tags: [Brands]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 20 } }
 *       - { in: query, name: includeHidden, schema: { type: string, enum: ['true', 'false'] } }
 *     responses:
 *       200: { description: "A page of brands: _id, name, isActive" }
 *       403: { description: No permission that allows picking a brand }
 *       404: { description: Business not found, or outside your businesses }
 */
router.get(
  '/lookup',
  canAny([
    ['products', 'read'],
    ['orders', 'create'],
    ['orders', 'update']
  ]),
  validateQuery(brandLookupQuerySchema),
  lookupBrands
);

/**
 * @swagger
 * /brands:
 *   get:
 *     summary: A business's brands with how many articles use each
 *     tags: [Brands]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [active, hidden] } }
 *       - { in: query, name: search, schema: { type: string } }
 *     responses:
 *       200: { description: A page of brands with `articles` counts }
 *       404: { description: Business not found, or outside your businesses }
 *   post:
 *     summary: Add a brand — or get the one that already has that name
 *     description: >
 *       Create-or-get: "Qam Style", "qam  style" and "QAM-STYLE" are one brand; a hidden one is shown again.
 *       201 when made, 200 when it already existed. Allowed with stock add/change or order add/change.
 *     tags: [Brands]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, name]
 *             properties:
 *               business: { type: string }
 *               name: { type: string, maxLength: 60 }
 *     responses:
 *       200: { description: The brand that already existed }
 *       201: { description: The brand that was made }
 *       400: { description: Empty or too long a name, or 200 brands already }
 *       404: { description: Business not found, or outside your businesses }
 */
router
  .route('/')
  .get(can('products', 'read'), validateQuery(brandListQuerySchema), getBrands)
  .post(
    canAny([
      ['products', 'create'],
      ['products', 'update'],
      ['orders', 'create'],
      ['orders', 'update']
    ]),
    restrictBusinessToScope(),
    validate(brandCreateSchema),
    createBrand
  );

/**
 * @swagger
 * /brands/{id}:
 *   put:
 *     summary: Rename a brand, hide it, or show it again
 *     description: Hiding keeps the brand on old orders; it only leaves the pickers. Needs stock edit access.
 *     tags: [Brands]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string, maxLength: 60 }
 *               isActive: { type: boolean }
 *     responses:
 *       200: { description: The brand }
 *       400: { description: Another brand in this business already has that name }
 *       404: { description: Not found, or outside your businesses }
 */
router.put(
  '/:id',
  can('products', 'update'),
  loadScoped(Brand),
  validate(brandUpdateSchema),
  updateBrand
);

export default router;
