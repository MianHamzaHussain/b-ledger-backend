import express from 'express';
import { protect } from '../middlewares/auth.js';
import { can, loadScoped } from '../middlewares/permissions.js';
import advancedResults from '../middlewares/advancedResults.js';
import { BUSINESS_LIST_FIELDS } from '../utils/businessListFields.js';
import { validate, validateQuery } from '../middlewares/validate.js';
import {
  ownBusinessesOnly,
  lookupBusinesses,
  lookupBusiness
} from '../controllers/businessLookupController.js';
import Business from '../models/Business.js';
import {
  businessCreateSchema,
  businessUpdateSchema,
  businessLookupQuerySchema
} from '../schemas/businesses.js';
import {
  getBusinesses,
  getBusiness,
  createBusiness,
  updateBusiness,
  deleteBusiness,
  getGettingStarted
} from '../controllers/businessController.js';

const router = express.Router();

/** Fields only an admin may set — silently dropped for anyone else, like other protected fields. */
const adminOnlyFields =
  (...fields) =>
  (req, res, next) => {
    if (!req.user.role?.fullAccess) for (const f of fields) delete req.body[f];
    next();
  };

router.use(protect);

/**
 * @swagger
 * /businesses/lookup:
 *   get:
 *     summary: Pick a business by name (any signed-in user, own businesses only)
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *     responses:
 *       200: { description: "_id, name, logo, brandColor" }
 * /businesses/lookup/{id}:
 *   get:
 *     summary: One business the person may work in
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Name, logo, colour and categories with their sizes }
 *       404: { description: Not found or not yours }
 */
router.get(
  '/lookup',
  validateQuery(businessLookupQuerySchema),
  ownBusinessesOnly,
  lookupBusinesses
);
router.get('/lookup/:id', ownBusinessesOnly, lookupBusiness);

/**
 * @swagger
 * /businesses:
 *   get:
 *     summary: Get all businesses
 *     tags: [Businesses]
 *     description: >
 *       Scoped. A user whose `businesses` permission has scope `own` sees only
 *       the businesses listed in their `assignedBusinesses`; scope `all` and
 *       admins see every business. Category is populated.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search,   schema: { type: string } }
 *       - { in: query, name: categories, schema: { type: string }, description: "Category ObjectId — businesses that sell in it" }
 *       - { in: query, name: category, schema: { type: string }, description: "Deprecated — only the first category" }
 *       - { in: query, name: status,   schema: { type: string, enum: [active, inactive] } }
 *       - { in: query, name: page,     schema: { type: integer } }
 *       - { in: query, name: limit,    schema: { type: integer } }
 *     responses:
 *       200: { description: List of businesses }
 *       403: { $ref: '#/components/responses/Forbidden' }
 *   post:
 *     summary: Create a business
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Business' }
 *           example:
 *             name: Acme Clothing
 *             categories: [60d0fe4f5311236168a109cc]   # first = default; the old single `category` still works (deprecated)
 *             storeLink: https://acme-clothing.myshopify.com
 *             facebookLink: https://facebook.com/acmeclothing
 *             instagramLink: https://instagram.com/acmeclothing
 *             whatsappNumber: "+923001234567"
 *     responses:
 *       201: { description: Business created }
 *       400: { description: Validation error }
 */
router
  .route('/')
  .get(
    can('businesses', 'read'),
    // Lean list: name + category (the card) and the logo + colour the business switcher shows. Everything else — channels,
    // courier accounts, tax profile — comes from the detail-by-id endpoint.
    advancedResults(
      Business,
      [
        { path: 'category', select: 'name status' },
        { path: 'categories', select: 'name status' }
      ],
      ['name', 'storeLink', 'whatsappNumber'],
      BUSINESS_LIST_FIELDS
    ),
    getBusinesses
  )
  .post(
    can('businesses', 'create'),
    adminOnlyFields('isProtected'),
    validate(businessCreateSchema),
    createBusiness
  );

/**
 * @swagger
 * /businesses/{id}:
 *   get:
 *     summary: Get single business
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Business }
 *       404: { description: Not found, or outside your assigned businesses }
 *   put:
 *     summary: Update a business
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Business updated }
 *       404: { description: Not found, or outside your assigned businesses }
 *   delete:
 *     summary: Delete a business
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Business deleted }
 */
/**
 * @openapi
 * /businesses/{id}/getting-started:
 *   get:
 *     summary: Getting-started checklist — which setup steps this business has done
 *     tags: [Businesses]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ category, business, moneyAccounts, capital, khataPeople, khataEntry, materials, products, production, order, delivered, courierInvoice } booleans" }
 */
router.get(
  '/:id/getting-started',
  can('businesses', 'read'),
  loadScoped(Business),
  getGettingStarted
);

router
  .route('/:id')
  .get(can('businesses', 'read'), loadScoped(Business), getBusiness)
  .put(
    can('businesses', 'update'),
    loadScoped(Business),
    adminOnlyFields('isProtected'),
    validate(businessUpdateSchema),
    updateBusiness
  )
  .delete(can('businesses', 'delete'), loadScoped(Business), deleteBusiness);

export default router;
