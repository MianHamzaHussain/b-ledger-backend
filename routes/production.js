import express from 'express';
import { protect } from '../middlewares/auth.js';
import {
  can,
  loadScoped,
  restrictBusinessToScope,
  requirePermission
} from '../middlewares/permissions.js';
import advancedResults from '../middlewares/advancedResults.js';
import { batchSearch } from '../middlewares/batchSearch.js';
import { validate } from '../middlewares/validate.js';
import { batchTakeBackSchema } from '../schemas/production.js';
import ProductionBatch from '../models/ProductionBatch.js';
import { BATCH_LIST_SELECT, BATCH_LIST_POPULATE } from '../utils/batchList.js';
import {
  getBatches,
  getBatch,
  createBatch,
  updateBatch,
  closeBatch,
  deleteBatch,
  getTakeBackPreview,
  takeBackClosedBatch
} from '../controllers/productionController.js';

const router = express.Router();

router.use(protect);
// Production is costs through and through — it needs "See costs" as well as its
// own permission, so a production role can't reveal what articles cost.
router.use(requirePermission('costs', 'read'));

/**
 * @swagger
 * tags:
 *   - name: Production
 *     description: Stock batches — a product's variants received/produced at cost
 */

/**
 * @swagger
 * /production:
 *   get:
 *     summary: List production batches (lean — number, article, name, units, total cost)
 *     tags: [Production]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, schema: { type: string } }
 *       - { in: query, name: product, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [open, closed, taken-back] } }
 *       - { in: query, name: search, schema: { type: string, maxLength: 60 }, description: "The article's name or article number (any part, any case) or the batch number (12, #12 or 0012)" }
 *     responses:
 *       200: { description: List of batches }
 *   post:
 *     summary: Start a draft batch (one product, several variants with qty + cost)
 *     tags: [Production]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, product, lines]
 *             properties:
 *               business: { type: string }
 *               product:  { type: string }
 *               lines:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     variantId: { type: string }
 *                     quantity:  { type: integer }
 *                     salePrice: { type: number, description: Rupees — set on the variant at close }
 *                     costLines:
 *                       type: array
 *                       description: The variant's itemised costs; sum ÷ quantity = unit cost.
 *                       items:
 *                         type: object
 *                         properties:
 *                           label:  { type: string, example: Cloth }
 *                           amount: { type: number, description: Rupees }
 *                           fund:   { type: string, description: "'cash', 'bank', or a supplier party id (→ on credit)" }
 *     responses:
 *       201: { description: Draft batch created }
 */
router
  .route('/')
  .get(
    can('production', 'read'),
    // Lean list: product (article + name), total units, total cost, status. The
    // per-variant lines come from the detail-by-id endpoint.
    batchSearch,
    advancedResults(ProductionBatch, BATCH_LIST_POPULATE, [], BATCH_LIST_SELECT),
    getBatches
  )
  .post(can('production', 'create'), restrictBusinessToScope(), createBatch);

/**
 * @swagger
 * /production/{id}/close:
 *   post:
 *     summary: Close the batch — post to inventory, add stock, re-average cost
 *     description: >
 *       Posts Dr Inventory / Cr cash|bank|payable for the whole cost, then per
 *       variant adds the quantity to stock, re-averages the variant's cost, and
 *       sets its sale price. Optional `lines: [{ variantId, salePrice }]` in the
 *       body applies final sale-price adjustments from the close review.
 *     tags: [Production]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Batch closed — stock added, costs re-averaged }
 *       400: { description: Already closed, or no lines }
 */
router.post('/:id/close', can('production', 'update'), loadScoped(ProductionBatch), closeBatch);

/**
 * @swagger
 * /production/{id}/take-back-preview:
 *   get:
 *     summary: What taking a closed batch back would do (posts nothing)
 *     description: Each size's stock now and after, the money given back, the material returned — or why it can not be done.
 *     tags: [Production]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "{ refusal } or { sizes, money, materials }" }
 *       403: { description: Needs Production batches → Delete }
 *       404: { description: Not found, or outside your businesses }
 * /production/{id}/take-back:
 *   post:
 *     summary: Take a closed batch back (entered by mistake)
 *     description: >
 *       Reverses every entry the batch made, takes its pieces off the shelf, returns its material to the store and keeps the
 *       batch with who took it back and why. Refused while any piece is sold or held for an order.
 *     tags: [Production]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, minLength: 3, maxLength: 300 }
 *     responses:
 *       200: { description: The batch, now Taken back }
 *       400: { description: Refused, with the reason in words }
 *       403: { description: Needs Production batches → Delete }
 *       404: { description: Not found, or outside your businesses }
 */
router.get(
  '/:id/take-back-preview',
  can('production', 'delete'),
  loadScoped(ProductionBatch),
  getTakeBackPreview
);
router.post(
  '/:id/take-back',
  can('production', 'delete'),
  loadScoped(ProductionBatch),
  validate(batchTakeBackSchema),
  takeBackClosedBatch
);

/**
 * @swagger
 * /production/{id}:
 *   get: { summary: Get a batch, tags: [Production], security: [{ bearerAuth: [] }], responses: { 200: { description: Batch } } }
 *   put:
 *     summary: Edit a draft batch, or correct a closed batch (needs Production batches → Delete)
 *     description: >
 *       An open batch is edited freely. A closed batch keeps its sizes but its quantities, costs and sale
 *       prices can be corrected, with a required `reason`, by anyone holding Production batches → Delete: its
 *       close entry is reversed and the corrected one posted (dated today), the sizes' stock and costs
 *       re-averaged, and the share on pieces already sold trued up in COGS. Each correction is kept on the batch.
 *     tags: [Production]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Closed batch with changed variants or quantities }
 *       403: { description: Closed batch and the user is not an admin }
 *   delete: { summary: Delete a draft batch, tags: [Production], security: [{ bearerAuth: [] }], responses: { 200: { description: Deleted }, 400: { description: Closed } } }
 */
router
  .route('/:id')
  .get(can('production', 'read'), loadScoped(ProductionBatch), getBatch)
  .put(can('production', 'update'), loadScoped(ProductionBatch), updateBatch)
  .delete(can('production', 'delete'), loadScoped(ProductionBatch), deleteBatch);

export default router;
