import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { protect } from '../middlewares/auth.js';
import {
  can,
  loadScoped,
  restrictBusinessToScope,
  hideCosts,
  requirePermission
} from '../middlewares/permissions.js';
import advancedResults from '../middlewares/advancedResults.js';
import { validate, validateQuery } from '../middlewares/validate.js';
import {
  orderCreateSchema,
  orderUpdateSchema,
  orderStatusSchema,
  orderPaymentSchema,
  orderTripCostSchema,
  orderExchangeReturnSchema,
  orderRefundReturnSchema,
  orderSwapSchema,
  orderReplacementSchema,
  orderTrackingSchema,
  orderTrackingCheckSchema,
  orderComingBackSchema,
  orderAttemptSchema,
  orderNoteSchema,
  orderCustomerNoteSchema,
  orderShopifyNumberSchema,
  orderBookedForSchema,
  orderCourierConfirmSchema,
  orderLoadSheetSchema,
  orderPhrasesSchema,
  orderBookWaitingSchema,
  orderRefreshAllSchema,
  orderAirwayBillsSchema,
  orderPartialReturnSchema,
  orderVoidSchema,
  orderSentSizeSchema,
  orderSizeOptionsQuerySchema,
  orderSentSizePreviewQuerySchema,
  orderMoneySchema,
  orderRefundSchema,
  orderCreditSchema,
  orderWaiveCostsSchema,
  customCostSchema
} from '../schemas/orders.js';
import Order from '../models/Order.js';
import { hideVoided } from '../middlewares/hideVoided.js';
import { stageFilter } from '../middlewares/stageFilter.js';
import { logAccess } from '../middlewares/logAccess.js';
import { ORDER_LIST_FIELDS, ORDER_SEARCH_FIELDS } from '../utils/orderListFields.js';
import {
  getOrders,
  getOrder,
  getOrderNeighbours,
  markComingBack,
  clearComingBack,
  createOrder,
  updateOrder,
  exchangeReturn,
  getRefundQuote,
  getExchangeQuote,
  waiveCourierCosts,
  refundReturnOrder,
  createReplacement,
  swapOrder,
  receiveReturn,
  updateOrderStatus,
  updateOrderPayment,
  correctTripCost,
  updateOrderTracking,
  addDeliveryAttempt,
  updateOrderNote,
  updateOrderCustomerNote,
  updateOrderShopifyNumber,
  updateOrderBookedFor,
  addOrderAdvance,
  addOrderRefund,
  deleteOrderMoney,
  getVoidPreview,
  getSizeOptions,
  getSentSizePreview,
  sentDifferentSize,
  voidOrderById,
  getPriceHint,
  getOrderSummary,
  getCourierReady,
  getDeliverers,
  getAirwayBill,
  refreshCourierStatus,
  checkTrackingNumber,
  recheckCourier,
  refreshAllCouriers,
  getRequestPhrases,
  bookWaitingOrders,
  partialReturnOrder,
  printAirwayBills,
  setRequestPhrases,
  getCourierParcels,
  getParcelPreview,
  getLoadSheet,
  cancelCourierParcel,
  confirmCourierStatus,
  keepOrderCredit,
  addCustomCost,
  deleteCustomCost
} from '../controllers/orderController.js';

const router = express.Router();

router.use(protect);
// Order lines carry the cost snapshot — only people who may "See costs" get it.
router.use(hideCosts);

/**
 * @swagger
 * /orders/price-hint:
 *   get:
 *     summary: Last price a product/variant sold at (form prefill)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: product,   required: true, schema: { type: string } }
 *       - { in: query, name: variantId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ lastPrice: number | null }" }
 */
// Literal path before /:id so it is not swallowed as an id.
router.get('/price-hint', can('orders', 'read'), getPriceHint);

/**
 * @swagger
 * /orders/summary:
 *   get:
 *     summary: Today's parcel counts (dispatched, delivered, pending) and every status's count
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ createdToday, dispatchedToday, deliveredToday, pending, byStatus, byPhase (dispatched parcels by courier stage), returning, onRoute }" }
 *       404: { description: Outside your assigned businesses }
 */
router.get('/summary', can('orders', 'read'), getOrderSummary);

/**
 * @swagger
 * /orders/phrases:
 *   get:
 *     summary: The business's own one-tap courier requests
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "A list of short phrases (up to 12)" }
 *       404: { description: Business outside your scope }
 *   put:
 *     summary: Replace the business's own one-tap courier requests
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, phrases]
 *             properties:
 *               business: { type: string }
 *               phrases: { type: array, maxItems: 12, items: { type: string, maxLength: 60 } }
 *     responses:
 *       200: { description: The saved list, duplicates removed }
 */
/**
 * @swagger
 * /orders/book-waiting:
 *   post:
 *     summary: Book the orders that were waiting for a courier city that has reopened
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, orderIds]
 *             properties:
 *               business: { type: string }
 *               orderIds: { type: array, maxItems: 100, items: { type: string } }
 *     responses:
 *       200: { description: "{ booked, results: [{ id, ok, reason? }] }" }
 */
/**
 * Printing many bills asks the courier several times; a few batches a minute is plenty for a person, and
 * a stuck button must not hammer the courier's service.
 */
const airwayBillLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: req => String(req.user?.id ?? 'anonymous'),
  message: { success: false, error: 'Too many bill batches. Wait a minute and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false }
});

/**
 * @swagger
 * /orders/airway-bills:
 *   post:
 *     summary: The airway bills of many orders as one PDF (up to 100, in the order ticked)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, orderIds]
 *             properties:
 *               business: { type: string }
 *               orderIds: { type: array, maxItems: 100, items: { type: string } }
 *     responses:
 *       200: { description: "A PDF. `X-Airway-Skipped` names any parcel the courier gave no bill for." }
 *       400: { description: None of them was booked through a courier service }
 *       429: { description: Too many batches }
 */
router.post(
  '/airway-bills',
  can('orders', 'read'),
  airwayBillLimiter,
  restrictBusinessToScope(),
  validate(orderAirwayBillsSchema),
  logAccess('airway-bills'),
  printAirwayBills
);

/**
 * @swagger
 * /orders/courier-refresh-all:
 *   post:
 *     summary: Check every dispatched courier parcel of the business now (once a minute per business)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business]
 *             properties:
 *               business: { type: string }
 *     responses:
 *       200: { description: "{ checked, updated, errors }" }
 *       429: { description: Checked a moment ago — the message says how many seconds to wait }
 */
router.post(
  '/courier-refresh-all',
  can('orders', 'update'),
  restrictBusinessToScope(),
  validate(orderRefreshAllSchema),
  refreshAllCouriers
);

router.post(
  '/book-waiting',
  can('orders', 'update'),
  restrictBusinessToScope(),
  validate(orderBookWaitingSchema),
  bookWaitingOrders
);

router.get('/phrases', can('orders', 'read'), getRequestPhrases);
router.put(
  '/phrases',
  can('orders', 'update'),
  restrictBusinessToScope(),
  validate(orderPhrasesSchema),
  setRequestPhrases
);

/**
 * @swagger
 * /orders/courier-ready:
 *   get:
 *     summary: Parcels the courier reports as delivered or returned, waiting to be confirmed
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ data: [{ _id, orderNumber, customerName, kind, fee, ... }] }" }
 *       404: { description: Outside your assigned businesses }
 */
router.get('/courier-ready', can('orders', 'read'), getCourierReady);

/**
 * @swagger
 * /orders/load-sheet:
 *   post:
 *     summary: A courier load sheet (PDF) for parcels handed to the rider
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: A PDF }
 *       400: { description: None of the orders was booked through that courier }
 */
router.post(
  '/load-sheet',
  can('orders', 'update'),
  restrictBusinessToScope(),
  validate(orderLoadSheetSchema),
  getLoadSheet
);

/**
 * @swagger
 * /orders/deliverers:
 *   get:
 *     summary: Names already used as "delivered by" (newest first, up to 20)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Array of names }
 *       404: { description: Outside your assigned businesses }
 */
router.get('/deliverers', can('orders', 'read'), getDeliverers);

/**
 * @swagger
 * /orders/confirm-courier:
 *   post:
 *     summary: Confirm, in one go, the orders the courier reports as delivered or returned
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, orderIds]
 *             properties:
 *               business: { type: string }
 *               orderIds: { type: array, items: { type: string }, maxItems: 50 }
 *     responses:
 *       200: { description: "{ confirmed, results: [{ id, ok, status | reason }] }" }
 *       403: { description: Not assigned to that business }
 */
router.post(
  '/confirm-courier',
  can('orders', 'update'),
  restrictBusinessToScope(),
  validate(orderCourierConfirmSchema),
  confirmCourierStatus
);

/**
 * @swagger
 * /orders/{id}/airway-bill:
 *   get:
 *     summary: The courier's airway bill PDF for an order booked through its service
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: A PDF }
 *       400: { description: The order was not booked through a courier service }
 *       502: { description: The courier refused or could not be reached }
 */
router.get(
  '/:id/airway-bill',
  can('orders', 'read'),
  loadScoped(Order),
  logAccess('airway-bill'),
  getAirwayBill
);

/**
 * @swagger
 * /orders/{id}/coming-back:
 *   post:
 *     summary: Mark a hand-tracked, dispatched parcel as coming back
 *     description: >
 *       A mark, not a status: no stock, money or status changes. The parcel then shows under Returning (the stage filter and
 *       tile) like a connected parcel the courier says is returning. Refused for a parcel the courier follows by itself.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { note: { type: string, maxLength: 200 } } }
 *     responses:
 *       200: { description: Marked }
 *       400: { description: Not dispatched, followed by its courier, or already marked }
 *       404: { description: Not found, or outside your businesses }
 *   delete:
 *     summary: Take the coming-back mark off
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Cleared }
 *       400: { description: It was not marked }
 */
router
  .route('/:id/coming-back')
  .post(can('orders', 'update'), loadScoped(Order), validate(orderComingBackSchema), markComingBack)
  .delete(can('orders', 'update'), loadScoped(Order), clearComingBack);

/**
 * @swagger
 * /orders/{id}/tracking-check:
 *   post:
 *     summary: Ask the courier about a number before saving it (writes nothing)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "state: found, unknown, mismatch or not-checked" }
 *       404: { description: Order or courier not found }
 *       429: { description: Too many checks }
 */
router.post(
  '/:id/tracking-check',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderTrackingCheckSchema),
  checkTrackingNumber
);

/**
 * @swagger
 * /orders/{id}/courier-check:
 *   post:
 *     summary: Check a dispatched order's typed number again now (10 s cool-down)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "courierCheck and the order" }
 *       429: { description: Checked a moment ago }
 */
router.post('/:id/courier-check', can('orders', 'update'), loadScoped(Order), recheckCourier);

/**
 * @swagger
 * /orders/{id}/courier-refresh:
 *   post:
 *     summary: Ask the courier about this parcel now and apply its answer
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The order with its fresh courier status }
 *       400: { description: Not a dispatched parcel booked through a courier }
 */
router.post(
  '/:id/courier-refresh',
  can('orders', 'update'),
  loadScoped(Order),
  refreshCourierStatus
);

/**
 * @swagger
 * /orders/{id}/courier-cancel:
 *   post:
 *     summary: Cancel a booked parcel at the courier before pickup; back to Confirmed (reopen) or returned with no charge
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { reopen: { type: boolean, description: "true = back to Confirmed, tracking cleared, ready to book again" } } }
 *     responses:
 *       200: { description: The order (Confirmed when reopen, otherwise Returned) }
 *       400: { description: Not a dispatched courier-booked parcel }
 *       502: { description: The courier refused (for example, already picked up) }
 */
/**
 * @swagger
 * /orders/{id}/neighbours:
 *   get:
 *     summary: The orders just before and after this one in the filtered Orders list
 *     description: >
 *       Takes the same query as the list (status, search, dates, brand, …) and walks it by cursor on
 *       (createdAt, _id), so it works past page 25 and when this order no longer matches the filter.
 *       `prev` is the row above (newer), `next` the row below (older). Only `_id` and `orderNumber`.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "{ prev: { _id, orderNumber } | null, next: { _id, orderNumber } | null }" }
 *       404: { description: Not found, or outside your businesses }
 */
// loadScoped runs BEFORE hideVoided: a taken-back order must still find its place when the list is
// filtered to Taken back, while hideVoided then narrows the walk the same way the list does.
router.get(
  '/:id/neighbours',
  can('orders', 'read'),
  loadScoped(Order),
  hideVoided,
  stageFilter,
  getOrderNeighbours
);

/**
 * @swagger
 * /orders/{id}/courier-parcels:
 *   get:
 *     summary: Parcels already made on the courier's site for this order's customer
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: courier, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "[{ trackingNumber, orderRefNumber, cityName, invoicePayment }]" }
 */
router.get('/:id/courier-parcels', can('orders', 'read'), loadScoped(Order), getCourierParcels);

/**
 * @swagger
 * /orders/{id}/parcel-preview:
 *   get:
 *     summary: What the courier would receive if this order were booked now (sends nothing)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: courier, required: true, schema: { type: string } }
 *       - { in: query, name: remarks, schema: { type: string, maxLength: 250 } }
 *     responses:
 *       200: { description: "{ contents, remarks, phone, city, amount, pieces, pickup, problems[] }" }
 *       400: { description: The courier is not connected }
 */
router.get(
  '/:id/parcel-preview',
  can('orders', 'update'),
  loadScoped(Order),
  logAccess('parcel-preview'),
  getParcelPreview
);

router.post('/:id/courier-cancel', can('orders', 'update'), loadScoped(Order), cancelCourierParcel);

/**
 * @swagger
 * /orders:
 *   get:
 *     summary: Get all orders
 *     tags: [Orders]
 *     description: Scoped by business. Search matches order number, customer name or phone.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business,      schema: { type: string } }
 *       - { in: query, name: status,        schema: { type: string, enum: [pending, confirmed, dispatched, delivered, cancelled, returned] } }
 *       - { in: query, name: paymentStatus, schema: { type: string, enum: [unpaid, paid] } }
 *       - { in: query, name: search,        schema: { type: string } }
 *       - { in: query, name: "createdAt[gte]",   schema: { type: string, format: date-time }, description: "Date range on any of createdAt / dispatchedAt / deliveredAt, with [gte] and [lte]" }
 *       - { in: query, name: "deliveredAt[lte]", schema: { type: string, format: date-time } }
 *       - { in: query, name: page,          schema: { type: integer } }
 *       - { in: query, name: limit,         schema: { type: integer } }
 *     responses:
 *       200: { description: List of orders }
 *   post:
 *     summary: Create an order
 *     tags: [Orders]
 *     description: >
 *       Reserves stock atomically (rejects if any line is short), dedupes the
 *       customer by phone, and issues a sequential order number. Category-less —
 *       items must be products of the given business.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Order' }
 *           example:
 *             business: 60d0fe4f5311236168a109cc
 *             customerName: Sana
 *             contactNumber: "+923001234567"
 *             city: Lahore
 *             deliveryAddress: "House 1, Street 2"
 *             customerNote: "Gift pack, call before delivery"
 *             advanceAmount: 500
 *             courier: 60d0fe4f5311236168a109e0
 *             items:
 *               - { product: 60d0..., variantId: 60d0..., quantity: 2, unitPrice: 2500 }
 *     responses:
 *       201: { description: Order created }
 *       400: { description: Validation error or insufficient stock }
 *       403: { description: Not assigned to that business }
 */
router
  .route('/')
  .get(
    can('orders', 'read'),
    hideVoided,
    stageFilter,
    // Lean list: the cards show who it's for, #, today's serial, tracking, status, what was
    // ordered (names only), item count, total and payment. Full details (items, courier, remittance)
    // come from the detail-by-id endpoint. Search still matches name/phone/
    // tracking — that is the query filter, independent of the projection.
    advancedResults(Order, null, ORDER_SEARCH_FIELDS, ORDER_LIST_FIELDS),
    logAccess('order-list'),
    getOrders
  )
  .post(
    can('orders', 'create'),
    restrictBusinessToScope(),
    validate(orderCreateSchema),
    createOrder
  );

/**
 * @swagger
 * /orders/{id}:
 *   get:
 *     summary: Get single order
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Order }
 *       404: { description: Not found, or outside your businesses }
 *   put:
 *     summary: Edit an order (only while pending/confirmed — before it ships)
 *     description: >
 *       Re-validates the lines, atomically re-reserves stock, and re-snapshots
 *       the items. Refused once the order is dispatched, delivered or paid —
 *       then history is fixed and you cancel/return instead.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Not editable (already shipped/paid), or not enough stock }
 *       404: { description: Not found, or outside your businesses }
 */
router
  .route('/:id')
  .get(can('orders', 'read'), loadScoped(Order), logAccess('order'), getOrder)
  .put(can('orders', 'update'), loadScoped(Order), validate(orderUpdateSchema), updateOrder);

/**
 * @swagger
 * /orders/{id}/status:
 *   put:
 *     summary: Change fulfillment status (may restock / book a return expense)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status: { type: string, enum: [confirmed, dispatched, delivered, cancelled, returned] }
 *               trackingId: { type: string, description: "Required on dispatched — the courier consignment number" }
 *               note: { type: string, description: "Optional reason, shown on the order's timeline (max 300)" }
 *               deliveryCharge: { type: number, description: "Required on delivered (the delivery fee — on a prepaid order it comes off the courier's COD balance) and returned (the return fee, booked as an expense). 0 if none." }
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Illegal transition }
 */
/**
 * @swagger
 * /orders/{id}/exchange:
 *   post:
 *     summary: Exchange a delivered order for a replacement (return + new order)
 *     description: >
 *       Puts the original order's goods back, reverses its sale and refunds any
 *       COD, marks it "exchanged", and creates a linked replacement order for
 *       the new items. The price difference is the replacement's COD.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [items, returnCharge]
 *             properties:
 *               items: { type: array, items: { $ref: '#/components/schemas/OrderItem' } }
 *               courier: { type: string }
 *               returnCharge: { type: number, description: "What the courier billed to collect the original parcel (0 if none) — booked as an expense" }
 *     responses:
 *       201: { description: Replacement order created; original marked exchanged }
 *       400: { description: Not delivered, already exchanged, or not enough stock }
 *       404: { description: Not found, or outside your businesses }
 */
/**
 * @swagger
 * /orders/{id}/refund-return:
 *   post:
 *     summary: Delivered, then sent back for a refund — goods back, money owed back less what's kept
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Order now refunded; pay it with Refund paid }
 */
/**
 * @swagger
 * /orders/{id}/refund-quote:
 *   get:
 *     summary: The courier costs kept back from a refund or exchange, and the net payout
 *     description: >
 *       `exchangeCharge` is null except on a replacement whose delivery charge was booked at creation; then it is
 *       `{ charge, agreed, fromCredit, paidDirect }` — how much of the charge the customer's leftover credit covered
 *       and how much they paid directly or on the COD. Display only.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The quote }
 */
router.get('/:id/refund-quote', can('orders', 'read'), loadScoped(Order), getRefundQuote);

/**
 * @swagger
 * /orders/{id}/exchange-quote:
 *   get:
 *     summary: What an exchange would cost the customer — price difference plus the new parcel's courier cost
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: total, required: true, schema: { type: number }, description: The replacement's total (rupees) }
 *       - { in: query, name: swap, schema: { type: boolean }, description: A swap at the door (no COD) }
 *       - { in: query, name: lines, schema: { type: string }, description: "Only some items: <lineId>:<qty>,… — the credit is just their price" }
 *       - { in: query, name: free, schema: { type: boolean }, description: The shop pays the courier (the customer owes only the difference) }
 *       - { in: query, name: charge, schema: { type: number }, description: "The delivery charge agreed with the customer (rupees); not with free" }
 *       - { in: query, name: keepLeftover, schema: { type: boolean }, description: "Swap only: the shop keeps what the old order's credit leaves above this price (the response's `leftover`) instead of it counting toward the delivery charge" }
 *     responses:
 *       200: { description: "Whether they owe (COD or paid directly) or are owed, the cost lines, the estimate; with an agreed charge also owedBack, costs, extra and shopPays" }
 * /orders/{id}/courier-costs/waive:
 *   post:
 *     summary: Admin only — waive the courier-cost deductions on a refund or exchange, with a reason
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string }
 *     responses:
 *       200: { description: The order }
 *       403: { description: Not an admin }
 */
router.get('/:id/exchange-quote', can('orders', 'read'), loadScoped(Order), getExchangeQuote);
router.post(
  '/:id/courier-costs/waive',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderWaiveCostsSchema),
  waiveCourierCosts
);
router.post(
  '/:id/refund-return',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderRefundReturnSchema),
  refundReturnOrder
);

/**
 * @swagger
 * /orders/{id}/partial-return:
 *   post:
 *     summary: The customer kept some pieces and sent the others back — only those pieces are reversed
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [lines]
 *             properties:
 *               lines: { type: array, items: { type: object, properties: { line: { type: string }, quantity: { type: integer } } } }
 *               keep: { type: number, description: "Rupees kept back from the refund (default 0)" }
 *               returnBy: { type: string, enum: [customer, us] }
 *               note: { type: string }
 *     responses:
 *       200: { description: "The order, still Delivered, with `returnedItems` and a refund due to pay with Refund paid" }
 *       400: { description: Not delivered, already exchanged, more than is left, or every piece (use the whole-order flows) }
 */
router.post(
  '/:id/partial-return',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderPartialReturnSchema),
  partialReturnOrder
);

router.post(
  '/:id/exchange-return',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderExchangeReturnSchema),
  exchangeReturn
);

router.post(
  '/:id/exchange-replacement',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderReplacementSchema),
  createReplacement
);

/**
 * @openapi
 * /orders/{id}/swap:
 *   post:
 *     summary: Exchange by swapping at the door — the replacement goes out now
 *     description: >
 *       The original's sale becomes the customer's credit, which the replacement
 *       carries (its COD is the price difference). The old item comes back on the
 *       courier's reversal tracking number; its stock returns on receive-return.
 *       Body may carry `lines` (only some items are swapped; the rest is kept and stays Delivered),
 *       and the delivery charge for the new parcel: nothing (the usual estimate), `deliveryCharge` (rupees, the
 *       charge agreed with the customer — beyond the courier's cost it is delivery income), or `freeCourier` +
 *       `freeReason` (the shop pays the courier). The COD is always 0; what is due is paid in advance into
 *       `differenceAccount`. A TCS courier is refused (no reversal there); PostEx books it as a Replacement.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       201: { description: The replacement order }
 * /orders/{id}/receive-return:
 *   post:
 *     summary: Swap at the door — the old item has arrived back (stock returns)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: The original order }
 */
router.post(
  '/:id/swap',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderSwapSchema),
  swapOrder
);
router.post(
  '/:id/receive-return',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderExchangeReturnSchema),
  receiveReturn
);

/**
 * @openapi
 * /orders/{id}/attempts:
 *   post:
 *     summary: Log a failed delivery attempt on a parcel that is still out
 *     description: >
 *       Only a dispatched parcel. Changes no status and books nothing; it lets the
 *       courier report tell a first-time delivery from one that took several tries.
 *     tags: [Orders]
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
 *               reason: { type: string, enum: [not-available, refused, wrong-address, unreachable, other] }
 *               note: { type: string, maxLength: 200 }
 *     responses:
 *       201: { description: The order, with the attempt added }
 *       400: { description: Not a dispatched parcel, or an unknown reason }
 */
router.post(
  '/:id/attempts',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderAttemptSchema),
  addDeliveryAttempt
);

router.put(
  '/:id/status',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderStatusSchema),
  updateOrderStatus
);

/**
 * @swagger
 * /orders/{id}/payment:
 *   put:
 *     summary: Mark COD received / unpaid (independent of delivery status)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               paymentStatus: { type: string, enum: [unpaid, paid] }
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Only delivered orders can be marked paid }
 */
router.put(
  '/:id/payment',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderPaymentSchema),
  updateOrderPayment
);

/**
 * @swagger
 * /orders/{id}/trip-cost:
 *   post:
 *     tags: [Orders]
 *     summary: Correct what a self delivery's trip cost
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [deliveryCharge, reason]
 *             properties:
 *               deliveryCharge: { type: number }
 *               costAccount: { type: string }
 *               reason: { type: string }
 *               confirmLargeTripCost: { type: boolean }
 *     responses:
 *       200: { description: Corrected }
 *       400: { description: Not a delivered self delivery, or the books are locked }
 */
router.post(
  '/:id/trip-cost',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderTripCostSchema),
  correctTripCost
);

/**
 * @swagger
 * /orders/{id}/tracking:
 *   put:
 *     summary: Set or correct the courier tracking number
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               trackingId: { type: string, description: "Courier consignment number (empty to clear)" }
 *     responses:
 *       200: { description: Updated }
 */
router.put(
  '/:id/tracking',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderTrackingSchema),
  updateOrderTracking
);

/**
 * @swagger
 * /orders/{id}/booked-for:
 *   put:
 *     summary: Move a booked order's due day (only while it is booked)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [bookedFor]
 *             properties:
 *               bookedFor: { type: string, description: "A Pakistan day, YYYY-MM-DD, not in the past" }
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Not booked, or the day has passed }
 */
router.put(
  '/:id/booked-for',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderBookedForSchema),
  updateOrderBookedFor
);

/**
 * @swagger
 * /orders/{id}/shopify-number:
 *   put:
 *     summary: Set the Shopify store's number for the order (any status — reference only)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               shopifyOrderNumber: { type: string, description: "As Shopify shows it, e.g. 12355 (empty to clear)" }
 *     responses:
 *       200: { description: Updated }
 */
router.put(
  '/:id/shopify-number',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderShopifyNumberSchema),
  updateOrderShopifyNumber
);

/**
 * @swagger
 * /orders/{id}/customer-note:
 *   put:
 *     summary: Set the customer's request on the order (any status — changes nothing else)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               customerNote: { type: string, description: "The customer's request, max 500 (empty to clear)" }
 *     responses:
 *       200: { description: Updated }
 */
router.put(
  '/:id/customer-note',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderCustomerNoteSchema),
  updateOrderCustomerNote
);

/**
 * @swagger
 * /orders/{id}/note:
 *   put:
 *     summary: Set the order's note (any status — changes nothing else)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note: { type: string, description: "Free text, max 1000 (empty to clear)" }
 *     responses:
 *       200: { description: Updated }
 */
router.put(
  '/:id/note',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderNoteSchema),
  updateOrderNote
);

/**
 * @openapi
 * /orders/{id}/advances:
 *   post:
 *     summary: Record an advance the customer sent (booked the same day)
 *     description: Before dispatch it lowers the COD. After dispatch the COD is fixed, so it becomes a refund due.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount, account]
 *             properties:
 *               amount: { type: number }
 *               account: { type: string, description: "A money account id, or partner:<id>" }
 *               date: { type: string, format: date }
 *               note: { type: string }
 *     responses:
 *       201: { description: The order, with its customer money and refund due }
 * /orders/{id}/refunds:
 *   post:
 *     summary: Record money paid back to the customer (at most the refund due)
 *     description: >
 *       While some items wait for a replacement their credit is not a refund: it is refused unless
 *       `dropExchange` is true, and then the amount must be exactly that credit — the exchange ends.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       201: { description: The order }
 * /orders/{id}/customer-money/{rowId}:
 *   delete:
 *     summary: Remove an advance or refund entered by mistake (reverses its entry)
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: The order }
 */
router.post(
  '/:id/advances',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderMoneySchema),
  addOrderAdvance
);
router.post(
  '/:id/refunds',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderRefundSchema),
  addOrderRefund
);
router.delete(
  '/:id/customer-money/:rowId',
  can('orders', 'update'),
  loadScoped(Order),
  deleteOrderMoney
);

/**
 * @swagger
 * /orders/{id}/void-preview:
 *   get:
 *     summary: What taking this order back (as recorded by mistake) would do
 *     description: >
 *       Lists the entries that would be reversed, the stock that would move and the effect on cash and bank,
 *       or the reason it cannot be done. Posts nothing.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: The plan, with `refusal` set when the order cannot be taken back }
 *       404: { description: Not found, or outside your businesses }
 * /orders/{id}/void:
 *   post:
 *     summary: Take an order back — it was recorded by mistake and never happened
 *     description: >
 *       Reverses every entry the order made (dated today), puts its stock right and marks it Voided, keeping the
 *       record, its number and the reason. Never a delete. Refused, in words, while a courier parcel is out, an
 *       exchange or courier invoice or receipt involves it, or today is in a locked period.
 *     tags: [Orders]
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
 *               reason: { type: string, minLength: 3, maxLength: 200 }
 *     responses:
 *       200: { description: The voided order }
 *       400: { description: Refused — the message says what to undo first }
 *       403: { description: Needs the "take back an order" permission }
 *       404: { description: Not found, or outside your businesses }
 */
router.get('/:id/void-preview', can('orders', 'delete'), loadScoped(Order), getVoidPreview);
router.post(
  '/:id/void',
  can('orders', 'delete'),
  loadScoped(Order),
  validate(orderVoidSchema),
  voidOrderById
);

/**
 * @swagger
 * /orders/{id}/size-options:
 *   get:
 *     summary: The other sizes of one line's article, to choose the size that really went out
 *     description: Free to sell is a count. No price or cost is returned, so changing orders needs no Stock access.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: line, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "[{ variantId, label, freeToSell }]" }
 *       404: { description: Not found, outside your businesses, or the line is not on the order }
 * /orders/{id}/sent-size-preview:
 *   get:
 *     summary: What "sent a different size" would do (posts nothing)
 *     description: The refusal in words, or the sizes, how many are short afterwards and, for someone who may see costs, the cost change.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: line, required: true, schema: { type: string } }
 *       - { in: query, name: variantId, required: true, schema: { type: string } }
 *       - { in: query, name: quantity, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "{ refusal } or { from, to, quantity, fromFreeAfter, toFreeAfter, toShortAfter, slipSaysOld }" }
 * /orders/{id}/sent-size:
 *   post:
 *     summary: The order went out in a different size — make it say the size sent
 *     description: >
 *       Dispatched, delivered or returned orders only. Stock follows the shipment (M back, L off); a delivered order also
 *       posts one cost entry dated today; a returned one is relabelled only. The customer pays what was agreed.
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [line, variantId, quantity]
 *             properties:
 *               line: { type: string }
 *               variantId: { type: string }
 *               quantity: { type: integer, minimum: 1 }
 *               note: { type: string, maxLength: 200 }
 *     responses:
 *       200: { description: The order, now reading the size sent }
 *       400: { description: Refused, with the reason in words }
 *       404: { description: Not found, or outside your businesses }
 */
router.get(
  '/:id/size-options',
  can('orders', 'update'),
  loadScoped(Order),
  validateQuery(orderSizeOptionsQuerySchema),
  getSizeOptions
);
router.get(
  '/:id/sent-size-preview',
  can('orders', 'update'),
  loadScoped(Order),
  validateQuery(orderSentSizePreviewQuerySchema),
  getSentSizePreview
);
router.post(
  '/:id/sent-size',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderSentSizeSchema),
  sentDifferentSize
);

/**
 * @swagger
 * /orders/{id}/credit:
 *   post:
 *     summary: Keep a cancelled/returned order's refund due as credit on the customer's khata
 *     tags: [Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount]
 *             properties:
 *               amount: { type: number }
 *     responses:
 *       201: { description: The order }
 */
router.post(
  '/:id/credit',
  can('orders', 'update'),
  loadScoped(Order),
  validate(orderCreditSchema),
  keepOrderCredit
);

router.post(
  '/:id/custom-cost',
  can('orders', 'update'),
  requirePermission('costs', 'read'),
  loadScoped(Order),
  validate(customCostSchema),
  addCustomCost
);

router.delete(
  '/:id/custom-cost/:costId',
  can('orders', 'update'),
  requirePermission('costs', 'read'),
  loadScoped(Order),
  deleteCustomCost
);

export default router;
