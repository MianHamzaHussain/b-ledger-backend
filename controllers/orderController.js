import mongoose from 'mongoose';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import Order, { heldPaisaOf } from '../models/Order.js';
import Product from '../models/Product.js';
import Brand from '../models/Brand.js';
import { assertBrandOf } from '../utils/brands.js';
import Business from '../models/Business.js';
import Customer from '../models/Customer.js';
import Party from '../models/Party.js';
import JournalEntry from '../models/JournalEntry.js';
import { reserveStock, releaseStock, holdStock, unholdStock } from '../utils/stock.js';
import {
  holdForOrder,
  giveBackOrderStock,
  shipOrderStock,
  undoShipOrderStock,
  swapOrderStock,
  stockLines
} from '../utils/orderStock.js';
import { createCrudHandlers } from '../utils/crudController.js';
import { latestLock, reverseEntry } from '../utils/ledger.js';
import {
  assertTripCostSane,
  postTripCost,
  findTripCostEntry,
  selfDeliveryDeps,
  selfMoneyView
} from '../utils/selfDelivery.js';
import { postOrderSale, postReturnCharge, computeRemittance } from '../utils/orderPosting.js';
import { notify } from '../utils/notify.js';
import { pakistanDay } from '../utils/pakistanDay.js';
import { orderSummary } from '../utils/orderSummary.js';
import { refreshBusinessParcels, refreshParcel } from '../utils/courierSync.js';
import {
  checkTypedNow,
  checkableCourier,
  judgeNumber,
  serviceName
} from '../utils/couriers/adopt.js';
import { assertNotBlocked } from '../utils/customerBlock.js';
import { airwayBillsFor } from '../utils/airwayBills.js';
import {
  assertPartlyReturnable,
  coversWholeOrder,
  creditPieces,
  partialReturn,
  pickLines,
  takeBackPieces,
  valueOf,
  wordsOf
} from '../utils/partialReturn.js';
import {
  buildTimeline,
  itemsSummary,
  logActivity,
  logFieldChanges,
  logTextChange,
  rupees
} from '../utils/orderActivity.js';
import {
  attachParcel,
  bookParcel,
  findUnbookedFor,
  previewParcel
} from '../utils/couriers/booking.js';
import { adapterFor } from '../utils/couriers/index.js';
import { otherCourierNumber } from '../utils/couriers/trackingShape.js';
import { normalizePhone } from '../utils/phone.js';
import { buildListFilter } from '../utils/listFilter.js';
import { userCan } from '../utils/permissions.js';
import { ORDER_SEARCH_FIELDS } from '../utils/orderListFields.js';
import { toPaisa, fromPaisa } from '../utils/money.js';
import logger from '../utils/logger.js';
import { resolveMoney } from '../utils/moneyAccounts.js';
import {
  recordAdvance,
  recordRefund,
  removeCustomerMoney,
  keepAsCredit
} from '../utils/customerMoney.js';
import {
  recordCustomCost,
  recordCustomCostFromMaterial,
  removeCustomCost,
  moveCustomWipToCogs,
  writeOffCustomWip
} from '../utils/customCost.js';
import { upsertCustomerParty } from '../utils/customerParty.js';
import { refundQuote, refundReturn } from '../utils/refundReturn.js';
import { planVoid, voidOrder } from '../utils/voidOrder.js';
import { changeSentSize, sentSizePreview, sizeOptionsFor } from '../utils/sentSize.js';
import { putScratchInStock, scratchLines, takeScratchBack } from '../utils/scratchStock.js';
import {
  assertExchangeable,
  convertSaleToCredit,
  receiveReturnedGoods,
  creditForReplacement,
  markCreditMoved,
  markPartialCreditMoved,
  partialCreditFor,
  pendingExchangeRows
} from '../utils/exchange.js';
import {
  applyExchangeKeep,
  exchangeKeep,
  keepLeftoverCredit,
  releaseLeftoverCredit,
  settleCourierCosts,
  undoExchangeCosts,
  waiveExchangeCosts
} from '../utils/courierCosts.js';
import {
  ORDER_STATUS,
  ORDER_TRANSITIONS,
  PAYMENT_STATUS,
  PARTY_TYPES,
  SALES_CHANNELS,
  NOTIFICATION_TYPES,
  BEFORE_DISPATCH,
  EXCHANGE_COST_RULE
} from '../utils/constants.js';

/**
 * Raise a low-stock alert for any ordered variant now at/below its threshold.
 * A notification is an **optional side effect** (CLAUDE.md §5.4), so this must
 * never throw — it runs after the order is created, and a failure here must not
 * roll back a good order.
 */
const notifyLowStock = async (business, lineItems) => {
  try {
    const productIds = [...new Set(lineItems.map(i => String(i.product)))];
    const products = await Product.find({ _id: { $in: productIds } }).select(
      'name lowStockThreshold variants'
    );

    for (const product of products) {
      if (!product.lowStockThreshold) continue;
      for (const line of lineItems) {
        if (String(line.product) !== String(product._id)) continue;
        const variant = product.variants.id(line.variantId);
        if (variant && variant.stock <= product.lowStockThreshold) {
          await notify({
            business,
            type: NOTIFICATION_TYPES.LOW_STOCK,
            title: `Low stock: ${product.name}`,
            body:
              variant.stock < 0
                ? `${variant.label || 'Default'} — ${-variant.stock} short (sold without stock)`
                : `${variant.label || 'Default'} — ${variant.stock} left`,
            link: '/products'
          });
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, 'low-stock alert failed');
  }
};

const base = createCrudHandlers({
  model: Order,
  populate: [
    { path: 'courier', select: 'name' },
    { path: 'customer', select: 'name phone' }
  ]
});

/**
 * @route  GET /api/v1/orders      (orders:read — scoped)
 * @route  GET /api/v1/orders/:id  (orders:read — scoped)
 */
export const getOrders = base.getAll;

/**
 * A parcel can only be marked by a person when nobody else is following it: a connected parcel's stage comes from the courier,
 * and an order that is not out with a courier has nothing to come back from.
 */
const comingBackProblem = order => {
  if (order.status !== ORDER_STATUS.DISPATCHED) {
    return 'Only a dispatched parcel can be marked as coming back';
  }
  if (order.courierBooking?.trackingNumber) {
    return 'This parcel is followed through its courier, whose own stage says where it is — there is nothing to mark';
  }
  return null;
};

/**
 * @desc   Mark a hand-tracked, dispatched parcel as coming back. Nothing moves: no stock, no money, no status — it only says where
 *         the parcel is, and shows under Returning like a connected parcel the courier says is coming back.
 * @route  POST /api/v1/orders/:id/coming-back  (orders:update — scoped)
 */
export const markComingBack = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const problem = comingBackProblem(order);
  if (problem) return next(new ErrorResponse(problem, 400));
  if (order.comingBack?.at)
    return next(new ErrorResponse('This parcel is already marked as coming back', 400));

  order.comingBack = { at: new Date(), by: req.user.id, note: req.body.note };
  logActivity(order, req.user, {
    kind: 'courier',
    text: req.body.note ? `Marked as coming back: ${req.body.note}` : 'Marked as coming back'
  });
  await order.save();
  res.status(200).json({ success: true, data: { comingBack: order.comingBack } });
});

/**
 * @desc   Take the "coming back" mark off (it was delivered after all, or marked by mistake).
 * @route  DELETE /api/v1/orders/:id/coming-back  (orders:update — scoped)
 */
export const clearComingBack = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  if (!order.comingBack?.at)
    return next(new ErrorResponse('This parcel is not marked as coming back', 400));
  order.comingBack = undefined;
  logActivity(order, req.user, { kind: 'courier', text: 'No longer marked as coming back' });
  await order.save();
  res.status(200).json({ success: true, data: {} });
});

/**
 * @desc   The orders just before and after this one in the Orders list as the person has it filtered.
 *         The list's own filter (`buildListFilter`) plus a cursor on the sort key (`createdAt`, `_id`),
 *         so it works past page 25, after a reload, and when this order no longer matches the filter.
 *         Only ids and numbers come back, never customer data, so there is no access-log row.
 * @route  GET /api/v1/orders/:id/neighbours  (orders:read — scoped; same query as the list)
 */
export const getOrderNeighbours = asyncHandler(async (req, res) => {
  const base = buildListFilter(req.query, req.accessFilter, ORDER_SEARCH_FIELDS);
  const { createdAt: c, _id: id } = req.resource;
  const newer = { $or: [{ createdAt: { $gt: c } }, { createdAt: c, _id: { $gt: id } }] };
  const older = { $or: [{ createdAt: { $lt: c } }, { createdAt: c, _id: { $lt: id } }] };
  const pick = (cursor, sort) =>
    Order.findOne({ $and: [base, cursor] })
      .sort(sort)
      .select('_id orderNumber')
      .lean();
  const [prev, next] = await Promise.all([
    pick(newer, { createdAt: 1, _id: 1 }),
    pick(older, { createdAt: -1, _id: -1 })
  ]);
  res.status(200).json({ success: true, data: { prev: prev ?? null, next: next ?? null } });
});

/**
 * @desc   One order, with a remittance preview: what the merchant actually
 *         banks once the courier deducts its fee and withholds FBR taxes. The
 *         figure is state-aware — before delivery the courier has not billed its
 *         fee (`deliveryKnown: false`), so it reads as an estimate; after
 *         delivery it is exact. It uses the same math the ledger posts, so the
 *         number on the detail is the number that will hit the books.
 * @route  GET /api/v1/orders/:id  (orders:read — scoped)
 */
export const getOrder = asyncHandler(async (req, res) => {
  const order = req.resource;
  await order.populate([
    { path: 'courier', select: 'name' },
    { path: 'customerParty', select: 'name phone' },
    { path: 'customer', select: 'name phone' },
    // The timeline names who made each change.
    { path: 'statusHistory.by', select: 'name' },
    { path: 'activity.by', select: 'name' }
  ]);

  const codPaisa = toPaisa(order.codAmount);

  // A walk-in / counter sale has no courier: no delivery fee, no COD taxes — the
  // buyer simply owes the full balance, so the net receivable is the balance.
  // An order that merely hasn't been dispatched yet has no courier either, but it
  // will be collected on delivery — so it's a counter sale only if it came in as
  // a walk-in.
  let remittance;
  // A parcel we deliver ourselves is the same: no courier, so no fee or tax to take off.
  if ((!order.courier && order.source === SALES_CHANNELS.WALK_IN) || order.selfDelivery) {
    // Part-payments made from the customer's party page come off what is owed.
    const paidPaisa = order.paidPaisa || 0;
    remittance = {
      codAmount: order.codAmount,
      deliveryCharge: 0,
      withholdingTax: 0,
      salesTax: 0,
      paidSoFar: fromPaisa(paidPaisa),
      // A self-delivered parcel shows the whole amount (to collect, or collected); a counter
      // sale shows what is still owed after part-payments.
      netReceivable: order.selfDelivery
        ? order.codAmount
        : fromPaisa(Math.max(0, codPaisa - paidPaisa)),
      whtIsAsset: false,
      deliveryKnown: true,
      settled: order.paymentStatus === PAYMENT_STATUS.PAID,
      // Flag the counter-sale case so the client can label it "owed by customer".
      // A self-delivered parcel is NOT a counter sale (it is delivered later, takes advances and
      // can be sent back); it only shares the "nothing is withheld" figures.
      counterSale: !order.selfDelivery,
      selfDelivery: Boolean(order.selfDelivery),
      ...(order.selfDelivery ? await selfMoneyView(order) : {})
    };
  } else {
    const business = await Business.findById(order.business).select('codTax');
    const parts = computeRemittance(
      codPaisa,
      order.deliveryChargePaisa || 0,
      business?.codTax || {}
    );
    remittance = {
      codAmount: order.codAmount,
      deliveryCharge: fromPaisa(parts.deliveryPaisa),
      withholdingTax: fromPaisa(parts.whtPaisa),
      salesTax: fromPaisa(parts.salesTaxPaisa),
      netReceivable: fromPaisa(parts.bankPaisa),
      // Registered ⇒ the WHT is a reclaimable asset, not a permanent cost.
      whtIsAsset: parts.whtIsAsset,
      // Before delivery the courier has not billed the fee, so the net is an
      // estimate; once paid the remittance is settled and the number is final.
      deliveryKnown: order.deliveryChargePaisa != null,
      settled: order.paymentStatus === PAYMENT_STATUS.PAID,
      counterSale: false
    };
  }

  // The courier's bill for bringing the parcel back (return / exchange pickup).
  const returnCharge =
    order.returnChargePaisa != null ? fromPaisa(order.returnChargePaisa) : undefined;

  // The raw activity array stays out of the reply: the merged, cost-filtered `timeline` is the one
  // place the page reads it from, so a cost event can not leak through a second copy.
  const data = order.toObject();
  delete data.activity;
  res.status(200).json({
    success: true,
    data: { ...data, remittance, returnCharge, timeline: buildTimeline(order, req.user) }
  });
});

/**
 * Resolve and validate the order's courier — a Party of type `courier` for the
 * business. Required. Throws 400 if missing or not a courier party here. Shared
 * by create, edit and exchange.
 */
const resolveCourier = async (business, courierId) => {
  if (!courierId) throw new ErrorResponse('Please choose a courier', 400);
  const party = await Party.findOne({ _id: courierId, business, type: PARTY_TYPES.COURIER });
  if (!party) throw new ErrorResponse('That courier is not a courier party of this business', 400);
  return party._id;
};

/**
 * Resolve and validate a walk-in buyer's Party — a `customer`-type Party for the
 * business — so an unpaid counter sale's balance can be sub-ledgered to a name.
 * Required only when the sale is left unpaid. Throws 400 if missing or wrong.
 */
const resolveCustomerParty = async (business, partyId) => {
  if (!partyId) throw new ErrorResponse('Choose the customer this credit is owed by', 400);
  const party = await Party.findOne({ _id: partyId, business, type: PARTY_TYPES.CUSTOMER });
  if (!party)
    throw new ErrorResponse('That customer is not a customer party of this business', 400);
  return party._id;
};

/**
 * Validate order lines against a business's products and snapshot the name,
 * variant label and COST at order time (price is the negotiated input). Throws
 * a 400 on any bad line. Shared by create, edit and exchange — the three places
 * that build order lines.
 */
const buildLineItems = async (business, items, { keepBrands = new Set() } = {}) => {
  if (!items.length) return [];
  const lineItems = [];
  const brands = new Map();
  // A brand id → its name, checked against this business once per request.
  const brandOf = async (brandId, allowHidden) => {
    const key = `${brandId}:${allowHidden}`;
    if (!brands.has(key)) brands.set(key, await assertBrandOf(business, brandId, { allowHidden }));
    return brands.get(key);
  };
  for (const it of items) {
    const product = await Product.findOne({ _id: it.product, business });
    if (!product) throw new ErrorResponse('A selected product is not in this business', 400);

    const variant = product.variants.id(it.variantId);
    if (!variant) throw new ErrorResponse(`Variant not found for ${product.name}`, 400);

    const quantity = Number(it.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new ErrorResponse('Quantity must be a whole number of at least 1', 400);
    }
    const unitPrice = Number(it.unitPrice);
    if (!(unitPrice >= 0)) throw new ErrorResponse('Price must be 0 or more', 400);

    // The line's brand: the person's choice when they made one (an id, or null for none), else the article's own —
    // but an article's brand that has since been hidden is not carried onto new lines. A line that already carries a
    // hidden brand may keep it on an edit.
    let brand = null;
    if (it.brand) brand = await brandOf(it.brand, keepBrands.has(String(it.brand)));
    else if (it.brand === undefined && product.brand) {
      brand = await Brand.findOne({ _id: product.brand, business, isActive: true }).select('name');
    }

    lineItems.push({
      product: product._id,
      variantId: variant._id,
      productName: product.name,
      variantLabel: variant.label || 'Default',
      ...(brand ? { brand: brand._id, brandName: brand.name } : {}),
      quantity,
      unitPrice,
      unitCost: variant.costPrice
    });
  }
  return lineItems;
};

/**
 * @desc   Create an order: snapshot lines, reserve stock atomically, dedupe the
 *         customer, and issue a sequential number.
 * @route  POST /api/v1/orders  (orders:create)
 */
export const createOrder = asyncHandler(async (req, res, next) => {
  const {
    business,
    customerName,
    contactNumber,
    city,
    deliveryAddress,
    customerNote,
    shopifyOrderNumber,
    bookedFor,
    clientRef,
    source,
    items
  } = req.body;
  const customWork = req.body.customWork || [];
  const advanceAmount = Number(req.body.advanceAmount) || 0;

  if (!business) return next(new ErrorResponse('Please select a business', 400));
  if (bookedFor) assertNotPast(bookedFor);

  // Sent before? Answer with that order — no second order, no second stock reservation.
  const alreadyMade = clientRef && (await Order.findOne({ business, clientRef }));
  if (alreadyMade) return res.status(200).json({ success: true, data: alreadyMade });

  if ((items?.length ?? 0) + customWork.length === 0)
    return next(new ErrorResponse('Add at least one item or custom work', 400));
  if (!customerName || !contactNumber) {
    return next(new ErrorResponse('Customer name and contact number are required', 400));
  }

  const biz = await Business.findById(business);
  if (!biz) return next(new ErrorResponse('Business not found', 404));
  // Where the advance (or counter payment) went — checked before anything is held.
  const advanceMoney =
    advanceAmount > 0
      ? await resolveMoney(business, { account: req.body.advanceAccount }, req.user)
      : null;

  // A blocked customer needs an explicit "create anyway" — checked here, before stock is reserved.
  const blockedOverride = await assertNotBlocked(
    business,
    contactNumber,
    req.body.confirmBlocked,
    req.user
  );

  // Courier is chosen at dispatch, not here — a walk-in/counter sale has none.
  const lineItems = await buildLineItems(business, items);

  // A walk-in / counter sale is handed over the moment it is rung up: it is born
  // DELIVERED, has no courier and no COD taxes, and `advanceAmount` is the cash
  // actually taken at the counter. Anything still owed is credit — sub-ledgered
  // to a named customer party, so we must know who owes it.
  const isWalkIn = source === SALES_CHANNELS.WALK_IN;
  const total =
    lineItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0) +
    customWork.reduce((s, w) => s + w.price, 0);
  // A reduction ("no dupatta") can lower the price, but never below nothing.
  if (total < 0) return next(new ErrorResponse("The order total can't be below 0", 400));
  const owed = Math.max(0, total - advanceAmount);
  if (advanceAmount > total) {
    return next(new ErrorResponse('The advance is more than the order total', 400));
  }
  let customerParty;
  if (isWalkIn && owed > 0) {
    if (req.body.customerParty) {
      // An existing customer was picked from the search.
      customerParty = await resolveCustomerParty(business, req.body.customerParty);
    } else if (req.body.newCustomerParty) {
      // "New customer" was ticked — build one from the order's own details.
      customerParty = await upsertCustomerParty(business, customerName, contactNumber, req.user.id);
    } else {
      return next(
        new ErrorResponse(
          'Choose the customer this balance is owed by, or add them as a new customer',
          400
        )
      );
    }
  }

  // Atomic — throws (and unwinds itself) if any line lacks stock. A counter sale leaves the shelf now; every other order
  // only HOLDS its pieces (free to sell drops, the shelf does not) until it is dispatched (utils/orderStock.js).
  if (isWalkIn) await reserveStock(lineItems, { allowOversell: true });
  else await holdStock(lineItems, { allowOversell: true });

  let order;
  try {
    const customerPhone = normalizePhone(contactNumber);
    const customer = await Customer.findOneAndUpdate(
      { business, phone: customerPhone },
      {
        $set: { name: customerName, city },
        $setOnInsert: { business, phone: customerPhone, source: 'order', createdBy: req.user.id }
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    order = await Order.create({
      business,
      customer: customer._id,
      customerParty,
      source: source || undefined,
      customerName,
      contactNumber,
      city,
      deliveryAddress,
      customerNote: customerNote || undefined,
      shopifyOrderNumber: shopifyOrderNumber || undefined,
      clientRef: clientRef || undefined,
      blockedOverride,
      items: lineItems,
      customWork,
      // A counter sale takes its payment in the sale; any other order's advance
      // is booked as it arrives (below), which also derives the COD.
      advanceAmount: isWalkIn ? advanceAmount : 0,
      counterAccount: isWalkIn ? advanceMoney?.account : undefined,
      status: isWalkIn ? ORDER_STATUS.DELIVERED : bookedFor ? ORDER_STATUS.BOOKED : undefined,
      bookedFor: !isWalkIn && bookedFor ? bookedFor : undefined,
      stockReserved: !isWalkIn,
      paymentStatus: isWalkIn && owed <= 0 ? PAYMENT_STATUS.PAID : undefined,
      createdBy: req.user.id
    });

    // A counter sale is delivered on creation, so recognise the sale + COGS now
    // (the delivery transition that normally does this never happens for it).
    if (isWalkIn) {
      const entry = await postOrderSale(order, req.user.id);
      if (entry) {
        order.saleEntry = entry._id;
        await order.save();
      }
    } else if (advanceMoney) {
      await recordAdvance(order, {
        amount: advanceAmount,
        money: advanceMoney,
        userId: req.user.id
      });
    }

    // Ambient alerts — must never fail the order.
    await notify({
      business,
      type: NOTIFICATION_TYPES.NEW_ORDER,
      title: `New order #${order.orderNumber}`,
      body: `${customerName} · Rs ${order.total}`,
      link: '/orders'
    });
    await notifyLowStock(business, lineItems);

    res.status(201).json({ success: true, data: order });
  } catch (err) {
    // Order creation failed after stock was reserved — give it back, and drop
    // an order whose advance couldn't be booked rather than leave it half-made.
    await releaseStock(lineItems, { hold: !isWalkIn });
    if (order && !order.saleEntry) await Order.deleteOne({ _id: order._id });

    // Two sends of the same order racing (a double tap): the other one won the unique
    // index. Its stock is already held, ours was just given back — answer with its order.
    if (err.code === 11000 && clientRef) {
      const winner = await Order.findOne({ business, clientRef });
      if (winner) return res.status(200).json({ success: true, data: winner });
    }
    next(err);
  }
});

/** The plain-words fields an edit can change, each logged on its own. */
const EDIT_LOGGED_FIELDS = [
  { key: 'customerName', label: 'Customer name' },
  { key: 'contactNumber', label: 'Contact number' },
  { key: 'city', label: 'City' },
  { key: 'deliveryAddress', label: 'Delivery address' },
  { key: 'source', label: 'Source' },
  { key: 'shopifyOrderNumber', label: 'Shopify order number' }
];

/** A comparable fingerprint of an order's lines (product, size, quantity, price; custom work). */
/**
 * Lines that are still the same article and size but now sold under another brand (or none), in line order — so the
 * timeline can say "Brand changed on Lawn Suit: Qam Style → Glow". A line added or removed is "Items changed" already.
 */
const brandChanges = (before, after) =>
  before.flatMap((old, index) => {
    const now = after[index];
    if (!now || String(now.product) !== old.product || String(now.variantId) !== old.variantId)
      return [];
    if ((now.brandName ?? null) === (old.brandName ?? null)) return [];
    return [{ name: old.name, from: old.brandName, to: now.brandName }];
  });

const linesKey = (items = [], customWork = []) =>
  JSON.stringify([
    items.map(i => [String(i.product), String(i.variantId), i.quantity, i.unitPrice]),
    customWork.map(w => [w.description, w.price])
  ]);

/**
 * @desc   Edit an order before it ships. Allowed only while it is still
 *         `pending`/`confirmed` — stock is held but nothing has posted to the
 *         ledger yet. Once dispatched, delivered or paid, history is fixed and
 *         the honest correction is cancel/return, never a silent edit.
 *         Each changed field lands on the order's timeline, with who and from → to.
 * @route  PUT /api/v1/orders/:id  (orders:update — scoped)
 */
export const updateOrder = asyncHandler(async (req, res, next) => {
  const order = req.resource;

  const EDITABLE = BEFORE_DISPATCH;
  if (!EDITABLE.includes(order.status)) {
    return next(
      new ErrorResponse(
        'Only orders that have not been dispatched can be edited. Cancel or return it instead.',
        400
      )
    );
  }
  // Belt and suspenders: never edit anything already posted to the books.
  if (order.saleEntry || order.paymentEntry) {
    return next(
      new ErrorResponse('This order has posted accounting entries and can not be edited.', 400)
    );
  }

  const { customerName, contactNumber, city, deliveryAddress, source, items, shopifyOrderNumber } =
    req.body;
  const customWork = req.body.customWork || [];
  const business = order.business;

  if ((items?.length ?? 0) + customWork.length === 0)
    return next(new ErrorResponse('Add at least one item or custom work', 400));
  if (!customerName || !contactNumber) {
    return next(new ErrorResponse('Customer name and contact number are required', 400));
  }

  // Re-validate and re-snapshot the new lines against this business's products.
  const newItems = await buildLineItems(business, items, {
    keepBrands: new Set(order.items.filter(i => i.brand).map(i => String(i.brand)))
  });
  // Advances are money already booked — the new total can't drop below them.
  const newTotal =
    newItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0) +
    customWork.reduce((s, w) => s + w.price, 0);
  if (newTotal < 0) return next(new ErrorResponse("The order total can't be below 0", 400));
  if (order.advanceAmount > newTotal) {
    return next(
      new ErrorResponse(
        'The advance is more than the new total — refund part of it on the order first',
        400
      )
    );
  }

  // Phone is the customer identity — a changed number re-points to (or creates)
  // the right contact, mirroring createOrder.
  const customerPhone = normalizePhone(contactNumber);
  // Moving the order to a blocked customer's number needs the same "create anyway" as a new order. Asked BEFORE any stock
  // moves: the screen answers this refusal by asking and sending again, so a refusal after the swap would leave the new
  // lines held for an order that still has the old ones.
  if (customerPhone !== normalizePhone(order.contactNumber)) {
    const override = await assertNotBlocked(
      business,
      contactNumber,
      req.body.confirmBlocked,
      req.user
    );
    if (override) order.blockedOverride = override;
  }

  // Stock reconciliation on a transaction-less DB: free the old reservation,
  // take the new one. If the new one can't be met, restore the old exactly and
  // reject — never leave a partial deduction (backend CLAUDE.md §5.3.2).
  const oldLines = stockLines(order);
  const wasHeld = Boolean(order.stockReserved);
  try {
    await swapOrderStock(order, oldLines, newItems);
  } catch (err) {
    return next(err); // the old hold is already restored exactly
  }
  // If anything below fails, the swap is undone: new lines given back, old ones taken as they were.
  const undoSwap = async () => {
    await unholdStock(newItems);
    if (wasHeld) await holdStock(oldLines, { allowOversell: true });
    else await reserveStock(oldLines, { allowOversell: true });
    order.stockReserved = wasHeld;
  };

  const customer = await Customer.findOneAndUpdate(
    { business, phone: customerPhone },
    {
      $set: { name: customerName, city },
      $setOnInsert: { business, phone: customerPhone, source: 'order', createdBy: req.user.id }
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  );

  // What the order said before this edit, so the timeline can show "from → to" per field.
  const before = {
    customerName: order.customerName,
    contactNumber: order.contactNumber,
    city: order.city,
    deliveryAddress: order.deliveryAddress,
    source: order.source,
    shopifyOrderNumber: order.shopifyOrderNumber
  };
  const linesBefore = linesKey(order.items, order.customWork);
  const summaryBefore = itemsSummary(order);
  const brandsBefore = order.items.map(i => ({
    product: String(i.product),
    variantId: String(i.variantId),
    name: i.productName,
    brandName: i.brandName
  }));

  order.customer = customer._id;
  if (source) order.source = source;
  if (shopifyOrderNumber !== undefined) order.shopifyOrderNumber = shopifyOrderNumber || undefined;
  order.customerName = customerName;
  order.contactNumber = contactNumber;
  // A different city is a different question for the courier — stop waiting on the old one.
  if (order.city !== city) order.awaitingCity = undefined;
  order.city = city;
  order.deliveryAddress = deliveryAddress;
  order.items = newItems;
  order.customWork = customWork;
  order.updatedBy = req.user.id;

  logFieldChanges(order, req.user, before, EDIT_LOGGED_FIELDS);
  for (const change of brandChanges(brandsBefore, newItems)) {
    logActivity(order, req.user, {
      kind: 'items',
      text: `Brand changed on ${change.name}`,
      from: change.from ?? 'No brand',
      to: change.to ?? 'No brand'
    });
  }
  if (linesKey(newItems, customWork) !== linesBefore) {
    const count = newItems.reduce((s, i) => s + i.quantity, 0) + customWork.length;
    logActivity(order, req.user, {
      kind: 'items',
      text: 'Items changed',
      from: summaryBefore,
      to: `${count} item${count === 1 ? '' : 's'} · ${rupees(newTotal)}`
    });
  }
  try {
    await order.save();
  } catch (err) {
    await undoSwap();
    return next(err);
  }

  res.status(200).json({ success: true, data: order });
});

/** What the old order's credit leaves above the new price, when the person chose to keep it (a swap that is not free). */
const leftoverToKeep = (body, creditPaisa, totalPaisa) =>
  body.keepLeftover && body.isSwap && !body.freeCourier ? Math.max(0, creditPaisa - totalPaisa) : 0;

/** Book the pickup charge now, when the courier's bill is already known. */
const bookReturnCharge = async (order, returnCharge, userId) => {
  if (returnCharge == null) return;
  const returnChargePaisa = toPaisa(returnCharge);
  order.returnChargePaisa = returnChargePaisa;
  if (returnChargePaisa > 0) await postReturnCharge(order, fromPaisa(returnChargePaisa), userId);
};

/**
 * Create the replacement for an exchanged order — same customer, new items —
 * carrying the original's credit, so its COD is only the price difference.
 * Stock is reserved first, then `beforeCreate` runs (a swap turns the sale into
 * credit there); if anything fails the stock is given back and that step undone.
 */
const makeReplacement = async (original, body, userId, beforeCreate, { partial = false } = {}) => {
  const { items = [], customWork = [], courier } = body;
  const business = original.business;
  // The replacement inherits the original's courier unless a new one is chosen.
  const replacementCourier = courier ? await resolveCourier(business, courier) : original.courier;
  const newItems = await buildLineItems(business, items);
  const total =
    newItems.reduce((s, i) => s + i.unitPrice * i.quantity, 0) +
    customWork.reduce((s, w) => s + w.price, 0);
  if (total < 0) throw new ErrorResponse("The replacement total can't be below 0", 400);
  await holdStock(newItems, { allowOversell: true });
  let undo;
  try {
    undo = beforeCreate ? await beforeCreate() : null;
    // A partial exchange carries only the credit of the items that came back; a whole one, everything held.
    const credit = partial
      ? partialCreditFor(original, userId)
      : creditForReplacement(original, userId);
    const replacement = await Order.create({
      business,
      customer: original.customer,
      courier: replacementCourier,
      source: original.source,
      // A replacement is a new order: the customer may have moved.
      customerName: body.customerName || original.customerName,
      contactNumber: body.contactNumber || original.contactNumber,
      city: body.city ?? original.city,
      deliveryAddress: body.deliveryAddress ?? original.deliveryAddress,
      items: newItems,
      customWork,
      customerMoney: credit ? [credit] : [],
      exchangeOf: original._id,
      isSwap: Boolean(body.isSwap),
      exchangeCostRule: EXCHANGE_COST_RULE.NEW_PARCEL,
      // A replacement is an open order like any other: it holds its pieces until it is dispatched.
      stockReserved: true,
      createdBy: userId
    });
    if (partial) markPartialCreditMoved(original, replacement, credit?.amountPaisa ?? 0, userId);
    else markCreditMoved(original, replacement, credit?.amountPaisa ?? 0, userId);
    // A swap whose old order left more than this one costs: the shop may keep that leftover (the first parcel's delivery
    // charge, say) instead of letting it count toward this parcel's charge. Then the charge is worked out against the price
    // alone, and the leftover is kept on its own below.
    const leftoverPaisa = leftoverToKeep(
      body,
      credit?.amountPaisa ?? 0,
      toPaisa(replacement.total)
    );
    // The customer pays the new parcel's courier cost: kept back from the credit now, so the COD carries it.
    const keep = await exchangeKeep(original, {
      newTotalPaisa: toPaisa(replacement.total),
      creditPaisa: (credit?.amountPaisa ?? 0) - leftoverPaisa,
      isSwap: Boolean(body.isSwap),
      freeCourier: Boolean(body.freeCourier),
      agreedPaisa: toPaisa(body.deliveryCharge ?? 0)
    });
    if (body.freeCourier) {
      // The shop pays the courier: nothing is kept now and nothing comes off a later payout.
      logActivity(
        replacement,
        { id: userId },
        { kind: 'cost', text: `Delivery made free — ${body.freeReason}` }
      );
      await waiveExchangeCosts(replacement, body.freeReason, userId);
    } else {
      if (keep.agreed) {
        logActivity(
          replacement,
          { id: userId },
          {
            kind: 'cost',
            text: `Delivery charge agreed with the customer — ${rupees(fromPaisa(keep.keepPaisa))}`
          }
        );
      }
      // Nothing to keep (no cost known yet, or the customer is owed money) is a no-op; an agreed charge is settled here.
      await applyExchangeKeep(replacement, keep, userId);
    }
    await keepLeftoverCredit(replacement, {
      leftoverPaisa,
      fromNumber: original.orderNumber,
      userId
    });
    return replacement;
  } catch (err) {
    await unholdStock(newItems);
    if (undo) await undo();
    throw err;
  }
};

/**
 * @desc   Exchange, return first: the old item is back. Its stock returns and its
 *         sale becomes the customer's credit, waiting for the replacement. The
 *         courier's COD, delivery charge and taxes stand — they happened.
 * @route  POST /api/v1/orders/:id/exchange-return  (orders:update — scoped)
 */
export const exchangeReturn = asyncHandler(async (req, res) => {
  const original = req.resource;

  // Only SOME items come back: their price becomes the credit, the rest of the order is kept and stays Delivered.
  if (req.body.lines?.length) {
    assertPartlyReturnable(original);
    const picked = pickLines(original, req.body.lines);
    if (!coversWholeOrder(original, picked)) {
      const { amountPaisa } = await creditPieces(original, picked, {
        userId: req.user.id,
        forExchange: true,
        returnBy: 'customer',
        returnCourierName: req.body.returnCourierName,
        reversalTrackingId: req.body.reversalTrackingId,
        note: req.body.note
      });
      await takeBackPieces(original, picked, req.user.id);
      logActivity(original, req.user, {
        kind: 'money',
        text: `Exchange: ${wordsOf(picked)} sent back — ${rupees(fromPaisa(amountPaisa))} credit for the replacement`
      });
      await original.save();
      return res.status(200).json({ success: true, data: original });
    }
  }

  assertExchangeable(original);

  await convertSaleToCredit(original, req.user.id);
  await receiveReturnedGoods(original, req.user.id);
  // The customer sent it back on their own courier, at their cost — it is never
  // on our invoice, so its charge is closed now rather than left open.
  original.returnShipping = { by: 'customer', courierName: req.body.returnCourierName };
  original.returnChargePaisa = 0;
  if (req.body.reversalTrackingId) original.reversalTrackingId = req.body.reversalTrackingId;
  original.$locals.statusNote = req.body.note;
  await original.save();

  res.status(200).json({ success: true, data: original });
});

/**
 * @desc   What a refund would normally keep back: delivery charge (if billed) + tax.
 * @route  GET /api/v1/orders/:id/refund-quote  (orders:read — scoped)
 */
export const getRefundQuote = asyncHandler(async (req, res) => {
  const q = await refundQuote(req.resource, {
    returnBy: req.query.returnBy === 'us' ? 'us' : undefined
  });
  res.status(200).json({
    success: true,
    data: {
      paid: fromPaisa(q.paidPaisa),
      share: fromPaisa(q.sharePaisa),
      lines: q.lines.map(l => ({
        label: l.label,
        amount: fromPaisa(l.amountPaisa),
        source: l.source,
        isFinal: l.isFinal,
        parcel: l.parcel
      })),
      totalCost: fromPaisa(q.totalCostPaisa),
      netRefund: fromPaisa(q.netRefundPaisa),
      isFinal: q.isFinal,
      waitingFor: q.waitingFor,
      settled: q.settled,
      waived: q.waived,
      reason: q.reason,
      exchangeCharge: q.exchangeCharge
        ? {
            charge: fromPaisa(q.exchangeCharge.chargePaisa),
            agreed: q.exchangeCharge.agreed,
            fromCredit: fromPaisa(q.exchangeCharge.fromCreditPaisa),
            paidDirect: fromPaisa(q.exchangeCharge.paidDirectPaisa),
            leftoverKept: fromPaisa(q.exchangeCharge.leftoverKeptPaisa)
          }
        : null
    }
  });
});

/**
 * @desc   What an exchange would cost the customer, before the replacement is made: the price difference plus the
 *         new parcel's courier cost. `owes` true → they pay `cod` (return first) or `pays` (swap); false → they are
 *         owed money back, less `fixed` (the costs known now) and the replacement's tax on nothing.
 * @route  GET /api/v1/orders/:id/exchange-quote?total=<replacement total, rupees>&swap=true|false&lines=&free=&charge=&keepLeftover=  (orders:read)
 */
export const getExchangeQuote = asyncHandler(async (req, res, next) => {
  const original = req.resource;
  const total = Number(req.query.total);
  if (!Number.isFinite(total) || total < 0) {
    return next(new ErrorResponse('Give the replacement total', 400));
  }
  // A delivered original still holds its COD as cash; once returned it is already credit on the order.
  let creditPaisa =
    heldPaisaOf(original) +
    (original.status === ORDER_STATUS.DELIVERED ? toPaisa(original.codAmount) : 0);
  // Only some items exchanged: the credit is just their price (`lines=<lineId>:<qty>,…`).
  let isPartial = false;
  if (req.query.lines) {
    const asked = String(req.query.lines)
      .split(',')
      .filter(Boolean)
      .map(part => {
        const [line, quantity] = part.split(':');
        return { line, quantity: Number(quantity) };
      });
    if (asked.some(a => !a.line || !Number.isInteger(a.quantity) || a.quantity < 1)) {
      return next(new ErrorResponse('Choose which items, and how many of each', 400));
    }
    const picked = pickLines(original, asked);
    if (!coversWholeOrder(original, picked)) {
      isPartial = true;
      creditPaisa = valueOf(picked).amountPaisa;
    }
  } else if (original.status === ORDER_STATUS.DELIVERED && pendingExchangeRows(original).length) {
    // The items are already back (return first): the credit waiting for this replacement.
    isPartial = true;
    creditPaisa = pendingExchangeRows(original).reduce((sum, r) => sum + r.amountPaisa, 0);
  }
  const isSwap = req.query.swap === 'true';
  const free = req.query.free === 'true';
  // The charge agreed with the customer, in rupees (`charge=500`); absent or 0 is the usual estimate.
  const charge = req.query.charge === undefined ? 0 : Number(req.query.charge);
  if (!Number.isFinite(charge) || charge < 0) {
    return next(new ErrorResponse('Give the agreed charge as a number', 400));
  }
  if (free && charge > 0) {
    return next(new ErrorResponse('Choose one: an agreed charge or free delivery', 400));
  }
  // What the old order leaves above this price (a swap that is not free) — the person may choose to keep it.
  const leftoverPaisa = isSwap && !free ? Math.max(0, creditPaisa - toPaisa(total)) : 0;
  const keepsLeftover = leftoverPaisa > 0 && req.query.keepLeftover === 'true';
  const keep = await exchangeKeep(original, {
    newTotalPaisa: toPaisa(total),
    creditPaisa: keepsLeftover ? creditPaisa - leftoverPaisa : creditPaisa,
    isSwap,
    freeCourier: free,
    agreedPaisa: toPaisa(charge)
  });
  res.status(200).json({
    success: true,
    data: {
      leftover: fromPaisa(leftoverPaisa),
      keepsLeftover,
      owes: keep.owes,
      isSwap,
      isPartial,
      free,
      agreed: Boolean(keep.agreed),
      credit: fromPaisa(creditPaisa),
      difference: fromPaisa(keep.diffPaisa),
      cod: fromPaisa(keep.codPaisa),
      pays: isSwap && keep.owes ? fromPaisa(keep.basePaisa) : 0,
      keep: fromPaisa(keep.keepPaisa),
      knownCosts: fromPaisa(keep.fixedPaisa),
      // If they are owed money: about this much once PostEx has billed the new parcel.
      estimatedPayout: keep.owes || keep.agreed ? 0 : Math.max(0, fromPaisa(-keep.basePaisa)),
      // An agreed charge: what comes back at once, what the courier is expected to cost, and who bears the gap.
      owedBack: keep.agreed ? fromPaisa(keep.owedBackPaisa) : 0,
      costs: keep.agreed ? fromPaisa(keep.costPaisa) : 0,
      extra: keep.agreed ? fromPaisa(keep.extraPaisa) : 0,
      shopPays: keep.agreed ? fromPaisa(keep.shopPaysPaisa) : 0,
      lines: keep.lines.map(l => ({
        label: l.label,
        amount: fromPaisa(l.amountPaisa),
        source: l.source
      }))
    }
  });
});

/**
 * @desc   An admin waives the courier-cost deductions on a refund or exchange (a faulty item): the customer gets
 *         back everything and the reason is kept on the order.
 * @route  POST /api/v1/orders/:id/courier-costs/waive  (orders:update — scoped; admin only)
 */
export const waiveCourierCosts = asyncHandler(async (req, res) => {
  const order = req.resource;
  await settleCourierCosts(order, {
    userId: req.user.id,
    user: req.user,
    waive: true,
    reason: req.body.reason
  });
  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Delivered, then sent back for a refund: goods back in stock, the sale
 *         becomes what's owed back, less what's kept. Pay it with "Refund paid".
 * @route  POST /api/v1/orders/:id/refund-return  (orders:update — scoped)
 */
export const refundReturnOrder = asyncHandler(async (req, res) => {
  const order = req.resource;
  await refundReturn(order, req.body, req.user.id);
  order.$locals.statusNote = req.body.note;
  await order.save();
  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   The customer kept some pieces of a delivered order and sent the others back: only those pieces
 *         go back to stock, their cost and sale are reversed, and what the customer paid for them becomes
 *         the order's refund due (paid with "Refund paid"). The order stays Delivered.
 * @route  POST /api/v1/orders/:id/partial-return  (orders:update — scoped)
 */
export const partialReturnOrder = asyncHandler(async (req, res) => {
  const order = req.resource;
  await partialReturn(order, req.body, req.user.id);
  await order.save();
  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Exchange, step 2 of return first: send the replacement, carrying the credit.
 * @route  POST /api/v1/orders/:id/exchange-replacement  (orders:update — scoped)
 */
export const createReplacement = asyncHandler(async (req, res, next) => {
  const original = req.resource;
  // Some items of a delivered order came back for an exchange and nothing has carried their credit yet.
  const partial =
    original.status === ORDER_STATUS.DELIVERED && pendingExchangeRows(original).length > 0;
  if (!partial && original.status !== ORDER_STATUS.EXCHANGED) {
    return next(new ErrorResponse('Record the item coming back first', 400));
  }
  if (!partial && original.exchangedFor) {
    return next(new ErrorResponse('A replacement was already sent for this order', 400));
  }

  const replacement = await makeReplacement(original, req.body, req.user.id, undefined, {
    partial
  });
  await original.save();
  res.status(201).json({ success: true, data: replacement });
});

/**
 * @desc   Exchange, swap at the door: the replacement goes out now and the rider
 *         brings the old item back on the courier's reversal tracking number.
 *         The sale becomes credit at once (the replacement's COD needs it); the
 *         stock comes back when the old item is received.
 * @route  POST /api/v1/orders/:id/swap  (orders:update — scoped)
 */
export const swapOrder = asyncHandler(async (req, res, next) => {
  const original = req.resource;

  // The reversal is a PostEx booking type; TCS has nothing like it. A courier tracked by hand is the shop's own business.
  const courierParty = original.courier
    ? await Party.findById(original.courier).select('integration.provider').lean()
    : null;
  if (courierParty?.integration?.provider === 'tcs') {
    return next(
      new ErrorResponse(
        'A swap at the door needs PostEx — use “Item came back” for other couriers',
        400
      )
    );
  }

  // Only some items are swapped: their price is the credit, the rest of the order is kept (and stays Delivered).
  let picked = null;
  if (req.body.lines?.length) {
    assertPartlyReturnable(original);
    const candidate = pickLines(original, req.body.lines);
    if (!coversWholeOrder(original, candidate)) picked = candidate;
  }
  if (!picked) assertExchangeable(original);

  // The rider swaps at the door and collects nothing: whatever the replacement
  // costs beyond the customer's credit is paid to us directly, before it goes.
  const credit = picked
    ? valueOf(picked).amountPaisa
    : heldPaisaOf(original) + toPaisa(original.codAmount);
  const newTotal =
    (await buildLineItems(original.business, req.body.items)).reduce(
      (s, i) => s + toPaisa(i.unitPrice) * i.quantity,
      0
    ) + (req.body.customWork || []).reduce((s, w) => s + toPaisa(w.price), 0);
  // What the customer pays directly: the price difference plus the new parcel's courier cost — the usual estimate, the
  // charge agreed with them, or nothing when it is free.
  const { owes, basePaisa: duePaisa } = await exchangeKeep(original, {
    newTotalPaisa: newTotal,
    creditPaisa: credit - leftoverToKeep({ ...req.body, isSwap: true }, credit, newTotal),
    isSwap: true,
    freeCourier: Boolean(req.body.freeCourier),
    agreedPaisa: toPaisa(req.body.deliveryCharge ?? 0)
  });
  const paysPaisa = owes ? duePaisa : 0;
  const differenceMoney =
    paysPaisa > 0 && req.body.differenceAccount
      ? await resolveMoney(original.business, { account: req.body.differenceAccount }, req.user)
      : null;
  if (paysPaisa > 0 && !differenceMoney) {
    return next(
      new ErrorResponse(
        'The customer pays the difference and the courier costs to you directly — choose where it came in',
        400
      )
    );
  }

  // Same courier as the original — it swaps both parcels in one visit.
  const body = { ...req.body, courier: undefined, isSwap: true };
  // The sale turns into credit only once the replacement stock is reserved, so
  // a shortfall leaves the original untouched.
  const replacement = await makeReplacement(
    original,
    body,
    req.user.id,
    async () => {
      if (picked) {
        // Some items: credit them now; their stock returns when the old item arrives (`receive-return`).
        const moneyRows = original.customerMoney.length;
        const itemRows = original.returnedItems.length;
        const { entry } = await creditPieces(original, picked, {
          userId: req.user.id,
          forExchange: true,
          stockPending: true,
          returnBy: 'us',
          reversalTrackingId: req.body.reversalTrackingId,
          note: req.body.note
        });
        return () => {
          original.customerMoney.splice(moneyRows);
          original.returnedItems.splice(itemRows);
          original.returnedPieces = original.returnedItems.reduce((n, r) => n + r.quantity, 0);
          return reverseEntry(entry._id, { userId: req.user.id, memo: 'Swap not completed' });
        };
      }
      const entry = await convertSaleToCredit(original, req.user.id);
      return entry
        ? () => reverseEntry(entry._id, { userId: req.user.id, memo: 'Swap not completed' })
        : null;
    },
    { partial: Boolean(picked) }
  );
  original.awaitingReturn = true;
  if (req.body.reversalTrackingId) original.reversalTrackingId = req.body.reversalTrackingId;
  original.$locals.statusNote = req.body.note;
  if (picked) {
    logActivity(original, req.user, {
      kind: 'money',
      text: `Swap: ${wordsOf(picked)} to come back — replaced by #${replacement.orderNumber}`
    });
  }
  await original.save();

  // What is due, paid in directly: an advance on the replacement, so its COD is 0.
  if (paysPaisa > 0) {
    await recordAdvance(replacement, {
      amount: fromPaisa(paysPaisa),
      money: differenceMoney,
      note: 'difference for the swap',
      userId: req.user.id
    });
  }

  res.status(201).json({ success: true, data: replacement });
});

/**
 * @desc   Swap at the door: the old item has arrived back — its stock returns.
 * @route  POST /api/v1/orders/:id/receive-return  (orders:update — scoped)
 */
export const receiveReturn = asyncHandler(async (req, res, next) => {
  const original = req.resource;
  if (!original.awaitingReturn) {
    return next(new ErrorResponse('This order is not waiting for an item to come back', 400));
  }
  // A swap of SOME items: only those pieces go back on the shelf. Otherwise the whole order comes back.
  const pending = (original.returnedItems ?? []).filter(r => r.stockPending);
  if (pending.length) {
    await takeBackPieces(
      original,
      pending.map(r => ({ item: original.items.id(r.line), quantity: r.quantity })),
      req.user.id
    );
    for (const row of pending) row.stockPending = undefined;
    original.awaitingReturn = false;
  } else {
    await receiveReturnedGoods(original, req.user.id);
  }
  await bookReturnCharge(original, req.body.returnCharge, req.user.id);
  if (req.body.reversalTrackingId) original.reversalTrackingId = req.body.reversalTrackingId;
  original.updatedBy = req.user.id;
  await original.save();

  res.status(200).json({ success: true, data: original });
});

/**
 * @desc   Advance the fulfillment status. Dispatch takes the courier and its
 *         tracking number; delivered/returned take the courier's final charge.
 *         Cancelling or returning restocks the items; a return also books its
 *         charge as an expense.
 * @route  PUT /api/v1/orders/:id/status  (orders:update — scoped)
 */
export const updateOrderStatus = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const { status } = req.body;

  if (!Object.values(ORDER_STATUS).includes(status)) {
    return next(new ErrorResponse('Invalid status', 400));
  }
  if (!(ORDER_TRANSITIONS[order.status] || []).includes(status)) {
    return next(new ErrorResponse(`Cannot change status from ${order.status} to ${status}`, 400));
  }

  // Booking needs the day it is due; it can not be in the past.
  if (status === ORDER_STATUS.BOOKED) {
    assertNotPast(req.body.bookedFor);
    order.bookedFor = req.body.bookedFor;
    order.bookingAlertedOn = undefined;
  }

  // A paid order is money in hand for goods the customer kept — it can never be
  // returned. (The transition table already prevents this, but the rule is
  // important enough to state and enforce explicitly.)
  if (status === ORDER_STATUS.RETURNED && order.paymentStatus === PAYMENT_STATUS.PAID) {
    return next(
      new ErrorResponse(
        'A paid order can not be returned — a return only applies to a parcel the customer refused.',
        400
      )
    );
  }

  // Dispatch hands the parcel to a courier (a courier-type party, which COD is
  // sub-ledgered to) and gets back a tracking number — both known right now.
  // The charge is NOT: the courier bills by weight, city and outcome, so it is
  // taken when the parcel lands (delivered / returned / exchanged) instead.
  if (status === ORDER_STATUS.DISPATCHED && req.body.selfDelivery) {
    // We take it ourselves: no courier, so none of a courier's tax or invoice. The tracking
    // number is optional (a slip may have been made on TCS or PostEx, and scanning still works).
    if (req.body.courier) {
      return next(new ErrorResponse('A parcel we deliver ourselves has no courier', 400));
    }
    if (order.isSwap) {
      return next(
        new ErrorResponse('A swap goes with the courier that takes the old item back', 400)
      );
    }
    if (!req.body.deliveredBy) {
      return next(new ErrorResponse('Enter who is delivering it', 400));
    }
    order.courier = undefined;
    order.selfDelivery = true;
    order.deliveredBy = req.body.deliveredBy;
    const slip = typeof req.body.trackingId === 'string' ? req.body.trackingId.trim() : '';
    order.trackingId = slip || undefined;
    order.attemptsTracked = true;
  } else if (status === ORDER_STATUS.DISPATCHED) {
    const courier = await resolveCourier(order.business, req.body.courier);
    // A swap goes with the courier that takes the old item back at the door.
    if (order.isSwap && order.courier && String(courier) !== String(order.courier)) {
      return next(
        new ErrorResponse('A swap goes with the same courier as the original order', 400)
      );
    }
    order.courier = courier;
    order.selfDelivery = false;
    order.deliveredBy = undefined;
    let trackingId = typeof req.body.trackingId === 'string' ? req.body.trackingId.trim() : '';
    if (req.body.bookWithCourier) {
      // The courier makes the tracking number itself; if it refuses, the order stays as it was.
      let booked;
      try {
        booked = await bookParcel(order, courier, { remarks: req.body.courierRemarks });
      } catch (err) {
        // Refused only because the courier does not serve this city: keep the order waiting for it, so
        // when the courier lists the city again somebody is told and can book it in one tap.
        if (err.code === 'CITY_NOT_SERVED') {
          await Order.updateOne(
            { _id: order._id },
            { $set: { awaitingCity: { courier, city: err.city, since: new Date() } } },
            { timestamps: false }
          );
        }
        throw err;
      }
      trackingId = booked.trackingNumber;
      logActivity(order, req.user, {
        kind: 'booking',
        text: 'Parcel booked with the courier’s service',
        to: trackingId
      });
    } else if (req.body.attachCourierParcel) {
      await attachParcel(order, courier, req.body.attachCourierParcel);
      trackingId = req.body.attachCourierParcel;
      logActivity(order, req.user, {
        kind: 'booking',
        text: 'Existing courier parcel attached',
        to: trackingId
      });
    }
    if (!trackingId) return next(new ErrorResponse('Enter the courier tracking number', 400));
    if (!req.body.bookWithCourier && !req.body.attachCourierParcel) {
      // A typed number is the person's word. If it plainly belongs to another courier, ask once more — never block.
      const warning = otherCourierNumber(
        trackingId,
        await Party.findById(courier).select('name courierService integration.provider')
      );
      if (warning) {
        if (!req.body.confirmOtherCourier) return next(new ErrorResponse(warning, 400));
        logActivity(order, req.user, {
          kind: 'courier',
          text: 'Number saved although it looks like another courier’s',
          to: trackingId
        });
      }
    }
    order.trackingId = trackingId;
    // From now on a failed try at the door can be logged on this parcel.
    order.attemptsTracked = true;
  }

  // The courier's charge is normally only known when its invoice arrives, so it
  // is optional here: left out, the charge stays open and is billed on the
  // courier invoice. Given (e.g. already on the courier's portal), it is booked
  // now, with 0 meaning "no charge".
  const isOutcome = status === ORDER_STATUS.DELIVERED || status === ORDER_STATUS.RETURNED;
  const chargeKnown = isOutcome && req.body.deliveryCharge !== undefined;
  const chargePaisa = chargeKnown ? toPaisa(req.body.deliveryCharge) : 0;

  // Checked before anything is posted. A trip cost always says which account paid it — never Cash by default.
  if (isOutcome && order.selfDelivery && chargePaisa > 0 && !req.body.costAccount) {
    return next(new ErrorResponse('Choose what the trip cost was paid from', 400));
  }
  if (status === ORDER_STATUS.DELIVERED && order.selfDelivery && chargeKnown) {
    assertTripCostSane(order, req.body.deliveryCharge, req.body.confirmLargeTripCost);
  }

  if (status === ORDER_STATUS.DELIVERED && chargeKnown) {
    // The fee may exceed the COD — a fully prepaid parcel still costs a fee,
    // which the courier takes out of what it owes us on other orders.
    order.deliveryChargePaisa = chargePaisa;
  }

  // Leaving the flow into a terminal state gives the pieces back: an open order just ends its hold, a parcel that already
  // left the shelf (returned) puts them back on it.
  if (status === ORDER_STATUS.CANCELLED || status === ORDER_STATUS.RETURNED) {
    await giveBackOrderStock(order);
  }

  if (order.status === ORDER_STATUS.CANCELLED && status === ORDER_STATUS.CREATED) {
    // Its made-from-scratch pieces come back out of stock first — refused if one
    // was sold meanwhile, before anything else changes.
    await takeScratchBack(order, req.user.id);
    await holdForOrder(order);
    if (order.customCostWriteOff) {
      await reverseEntry(order.customCostWriteOff, {
        userId: req.user.id,
        memo: `Reopen Custom WIP — order ${order.orderNumber}`
      });
      order.customCostWriteOff = undefined;
    }
  }

  // We delivered it ourselves: say where the cash went. Collected → straight into the money
  // account chosen (Cash if none); not collected → owed by the customer on their khata, and the
  // order stays unpaid exactly as a courier's would until it is settled.
  const selfDelivered = status === ORDER_STATUS.DELIVERED && order.selfDelivery;
  let collectedPaisa = 0;
  if (selfDelivered && !order.saleEntry) {
    if (req.body.collected === false) {
      order.customerParty = await upsertCustomerParty(
        order.business,
        order.customerName,
        order.contactNumber,
        req.user.id
      );
    } else {
      const money = await resolveMoney(order.business, { account: req.body.collectInto }, req.user);
      order.selfCollectAccount = money.account;
      collectedPaisa = toPaisa(order.codAmount);
    }
  }

  // Delivery is where revenue and cost of goods are recognised (once).
  if (status === ORDER_STATUS.DELIVERED && !order.saleEntry) {
    const entry = await postOrderSale(order, req.user.id);
    if (entry) order.saleEntry = entry._id;
    await moveCustomWipToCogs(order, req.user.id);
  }

  if (selfDelivered && collectedPaisa > 0) {
    order.paymentStatus = PAYMENT_STATUS.PAID;
    order.paidPaisa = collectedPaisa;
  }
  // What it cost us to take it ourselves (petrol, rider) — an expense paid from a money account.
  if (selfDelivered && chargeKnown && chargePaisa > 0) {
    const from = await resolveMoney(order.business, { account: req.body.costAccount }, req.user);
    await postTripCost(order, fromPaisa(chargePaisa), from.account, req.body.note, req.user.id);
  }

  // A return unwinds whatever was booked, and what the courier billed for the
  // refused parcel is a sunk cost — booked as an expense.
  if (status === ORDER_STATUS.RETURNED) {
    if (order.saleEntry) {
      await reverseEntry(order.saleEntry, {
        userId: req.user.id,
        memo: `Return of order ${order.orderNumber}`
      });
    }
    if (chargeKnown) {
      order.returnChargePaisa = chargePaisa;
      if (chargePaisa > 0) {
        const from = order.selfDelivery
          ? await resolveMoney(order.business, { account: req.body.costAccount }, req.user)
          : null;
        await postReturnCharge(
          order,
          fromPaisa(chargePaisa),
          req.user.id,
          from ? { account: from.account, note: req.body.note } : undefined
        );
      }
    }
  }

  // A made-from-scratch piece is still a finished piece: into stock, not a loss.
  // Other custom work (an alteration on a stock item) was spent — written off.
  if (status === ORDER_STATUS.CANCELLED || status === ORDER_STATUS.RETURNED) {
    // An exchange's replacement that never arrives: its costs were fixed assuming it would.
    await undoExchangeCosts(order, req.user.id);
    await releaseLeftoverCredit(order, req.user.id);
    if (scratchLines(order).length) {
      await putScratchInStock(order, req.body.scratchPieces, req.user.id);
    } else if (!order.customCostWriteOff) {
      const entry = await writeOffCustomWip(order, req.user.id);
      if (entry) order.customCostWriteOff = entry._id;
    }
  }

  // Only the typed branch: a booked or attached number came from the courier itself.
  const typedNumber =
    status === ORDER_STATUS.DISPATCHED &&
    !req.body.selfDelivery &&
    !req.body.bookWithCourier &&
    !req.body.attachCourierParcel;
  if (typedNumber && req.body.courierSaidUnknown) {
    await logSavedUnknown(order, req.user, order.courier, order.trackingId);
  }

  order.status = status;
  order.updatedBy = req.user.id;
  // The optional reason ("customer refused", "cancelled on call") lands on the
  // timeline entry the model writes for this change.
  order.$locals.statusNote = req.body.note;
  // DISPATCH is where the pieces leave the shelf. Last, after everything that can refuse (booking, the courier), and put back
  // if the save itself fails — never pieces gone from the shelf for an order still open.
  const shipped = status === ORDER_STATUS.DISPATCHED && (await shipOrderStock(order));
  try {
    await order.save();
  } catch (err) {
    if (shipped) await undoShipOrderStock(order);
    throw err;
  }

  if (typedNumber && req.body.checkCourier) {
    const courierCheck = await courierCheckAfterSave(order._id);
    const fresh = courierCheck.state === 'followed' ? await Order.findById(order._id) : order;
    return res.status(200).json({ success: true, data: { ...fresh.toJSON(), courierCheck } });
  }

  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Set the customer's request on the order. Allowed at any status — it
 *         changes nothing but that note.
 * @route  PUT /api/v1/orders/:id/customer-note  (orders:update — scoped)
 */
export const updateOrderCustomerNote = asyncHandler(async (req, res) => {
  const order = req.resource;

  logTextChange(order, req.user, {
    kind: 'customer-note',
    label: 'Customer’s request',
    before: order.customerNote,
    after: req.body.customerNote
  });
  order.customerNote = req.body.customerNote || undefined;
  order.updatedBy = req.user.id;
  await order.save();

  res.status(200).json({ success: true, data: order });
});

/**
 * A booking day must be given and must not already be over (Pakistan time).
 */
const assertNotPast = day => {
  if (!day) throw new ErrorResponse('Choose the day this order is booked for', 400);
  if (day < pakistanDay()) throw new ErrorResponse('That day has already passed', 400);
};

/**
 * @desc   Move a booked order's due day. Only while it is still booked; the daily alert starts
 *         again from the new day.
 * @route  PUT /api/v1/orders/:id/booked-for  (orders:update — scoped)
 */
export const updateOrderBookedFor = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  if (order.status !== ORDER_STATUS.BOOKED) {
    return next(new ErrorResponse('Only a booked order has a due day', 400));
  }
  assertNotPast(req.body.bookedFor);

  if (order.bookedFor !== req.body.bookedFor) {
    logActivity(order, req.user, {
      kind: 'booking',
      text: 'Booked day moved',
      from: order.bookedFor,
      to: req.body.bookedFor
    });
  }
  order.bookedFor = req.body.bookedFor;
  order.bookingAlertedOn = undefined;
  order.updatedBy = req.user.id;
  await order.save();

  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Set the Shopify store's own number for this order. Allowed at any status — a typo must
 *         be fixable after dispatch, and it changes nothing but the reference.
 * @route  PUT /api/v1/orders/:id/shopify-number  (orders:update — scoped)
 */
export const updateOrderShopifyNumber = asyncHandler(async (req, res) => {
  const order = req.resource;

  logTextChange(order, req.user, {
    kind: 'details',
    label: 'Shopify order number',
    before: order.shopifyOrderNumber,
    after: req.body.shopifyOrderNumber
  });
  order.shopifyOrderNumber = req.body.shopifyOrderNumber || undefined;
  order.updatedBy = req.user.id;
  await order.save();

  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Set the order's free note. Allowed at any status, even after dispatch
 *         or payment — it changes nothing but the note.
 * @route  PUT /api/v1/orders/:id/note  (orders:update — scoped)
 */
export const updateOrderNote = asyncHandler(async (req, res) => {
  const order = req.resource;

  logTextChange(order, req.user, {
    kind: 'note',
    label: 'Order note',
    before: order.note,
    after: req.body.note
  });
  order.note = req.body.note || undefined;
  order.updatedBy = req.user.id;
  await order.save();

  res.status(200).json({ success: true, data: order });
});

/**
 * The typed number's check right after a save, with the followed parcel's stage. It never fails the save: any
 * error is `not-checked`.
 */
const courierCheckAfterSave = async orderId => {
  try {
    const check = await checkTypedNow(orderId);
    if (check.state !== 'followed') return check;
    const order = await Order.findById(orderId);
    const fresh = await refreshParcel(order).catch(() => order);
    return {
      ...check,
      phase: fresh.courierBooking?.phase,
      lastStep: fresh.courierBooking?.lastStep
    };
  } catch (err) {
    logger.warn({ err: err.message }, 'typed tracking number not checked');
    return { state: 'not-checked' };
  }
};

/** A line on the timeline when a person saved a number the courier had just said it did not know. */
const logSavedUnknown = async (order, user, courierId, trackingId) => {
  const party = await Party.findById(courierId).select('integration.provider');
  logActivity(order, user, {
    kind: 'courier',
    text: `Saved although ${serviceName(party?.integration?.provider)} did not know this number`,
    to: trackingId
  });
};

/** Twenty checks a minute per person: each one calls the courier's own paid service. */
const CHECKS_PER_MINUTE = 20;
const checksBy = new Map();
export const clearTrackingCheckLimit = () => checksBy.clear();
const assertCheckAllowed = userId => {
  const now = Date.now();
  const recent = (checksBy.get(userId) ?? []).filter(at => now - at < 60_000);
  if (recent.length >= CHECKS_PER_MINUTE) {
    const wait = Math.ceil((60_000 - (now - recent[0])) / 1000);
    throw new ErrorResponse(`Too many checks. Try again in ${wait} seconds`, 429);
  }
  checksBy.set(userId, [...recent, now]);
};

/**
 * @desc   Ask the courier about a number BEFORE it is saved. Writes nothing.
 * @route  POST /api/v1/orders/:id/tracking-check  (orders:update — scoped)
 */
export const checkTrackingNumber = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const courierId = req.body.courier ?? order.courier;
  const reply = data => res.status(200).json({ success: true, data });

  if (!courierId || !req.body.trackingId) return reply({ state: 'not-checked' });
  const party = await Party.findOne({
    _id: courierId,
    business: order.business,
    type: PARTY_TYPES.COURIER
  });
  if (!party) return next(new ErrorResponse('Courier not found', 404));
  const link = await checkableCourier(party._id);
  if (link.why) return reply({ state: 'not-checked', why: link.why });

  assertCheckAllowed(String(req.user.id));
  try {
    // The order as it will be: going out now if it has not gone yet.
    const asSent = { ...order.toObject(), dispatchedAt: order.dispatchedAt ?? new Date() };
    reply(
      await judgeNumber(asSent, req.body.trackingId, {
        api: link.api,
        provider: link.provider,
        courierId: party._id
      })
    );
  } catch {
    reply({
      state: 'not-checked',
      why: `${serviceName(link.provider)} did not answer. You can dispatch; it will be checked again within 10 minutes.`
    });
  }
});

/** One "Check again" per order every ten seconds. */
const CHECK_AGAIN_MS = 10_000;
const checkedAgainAt = new Map();
export const clearCourierCheckCooldown = () => checkedAgainAt.clear();

/**
 * @desc   Check a dispatched order's typed number again now
 * @route  POST /api/v1/orders/:id/courier-check  (orders:update — scoped)
 */
export const recheckCourier = asyncHandler(async (req, res) => {
  const key = String(req.resource._id);
  const last = checkedAgainAt.get(key);
  if (last && Date.now() - last < CHECK_AGAIN_MS) {
    const wait = Math.ceil((CHECK_AGAIN_MS - (Date.now() - last)) / 1000);
    throw new ErrorResponse(`Checked a moment ago — try again in ${wait} seconds`, 429);
  }
  checkedAgainAt.set(key, Date.now());
  const courierCheck = await courierCheckAfterSave(req.resource._id);
  const order = await Order.findById(req.resource._id);
  res.status(200).json({ success: true, data: { courierCheck, order } });
});

/**
 * @desc   Set or correct the courier tracking number after dispatch.
 * @route  PUT /api/v1/orders/:id/tracking  (orders:update — scoped)
 */
export const updateOrderTracking = asyncHandler(async (req, res, next) => {
  const order = req.resource;

  const trackingId = typeof req.body.trackingId === 'string' ? req.body.trackingId.trim() : '';
  const given = order.courierBooking?.trackingNumber;
  if (given && trackingId !== given) {
    return next(
      new ErrorResponse(
        'This number came from the courier. To use another, cancel the parcel and book again.',
        400
      )
    );
  }
  const changed = trackingId !== (order.trackingId ?? '');
  if (changed && trackingId && order.courier) {
    const warning = otherCourierNumber(
      trackingId,
      await Party.findById(order.courier).select('name courierService integration.provider')
    );
    if (warning) {
      if (!req.body.confirmOtherCourier) return next(new ErrorResponse(warning, 400));
      logActivity(order, req.user, {
        kind: 'courier',
        text: 'Number saved although it looks like another courier’s',
        to: trackingId
      });
    }
  }
  // A new number is looked up on the next pass, not after the hour the old verdict waits.
  if (changed) order.adoptTry = undefined;
  logTextChange(order, req.user, {
    kind: 'courier',
    label: 'Tracking number',
    before: order.trackingId,
    after: trackingId
  });
  if (changed && trackingId && order.courier && req.body.courierSaidUnknown) {
    await logSavedUnknown(order, req.user, order.courier, trackingId);
  }
  order.trackingId = trackingId;
  order.updatedBy = req.user.id;
  await order.save();

  if (changed && trackingId && req.body.checkCourier) {
    const courierCheck = await courierCheckAfterSave(order._id);
    const fresh = courierCheck.state === 'followed' ? await Order.findById(order._id) : order;
    return res.status(200).json({ success: true, data: { ...fresh.toJSON(), courierCheck } });
  }

  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Log a failed try at the door on a parcel that is still out — so the
 *         courier report can separate "delivered first time" from "took
 *         several tries". Changes no status and books nothing.
 * @route  POST /api/v1/orders/:id/attempts  (orders:update — scoped)
 */
export const addDeliveryAttempt = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  if (order.status !== ORDER_STATUS.DISPATCHED) {
    return next(new ErrorResponse('Only a dispatched parcel can have a failed attempt', 400));
  }

  // `at` and `by` come from the server and the token, never from the body.
  order.deliveryAttempts.push({
    reason: req.body.reason,
    note: req.body.note || undefined,
    at: new Date(),
    by: req.user.id
  });
  order.updatedBy = req.user.id;
  await order.save();

  res.status(201).json({ success: true, data: order });
});

/**
 * @desc   Mark COD received (or reverse it) — independent of delivery status.
 * @route  PUT /api/v1/orders/:id/payment  (orders:update — scoped)
 */
export const updateOrderPayment = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const { paymentStatus } = req.body;

  if (order.status === ORDER_STATUS.VOIDED) {
    return next(new ErrorResponse('This order was taken back — it has no payment to change', 400));
  }
  if (!Object.values(PAYMENT_STATUS).includes(paymentStatus)) {
    return next(new ErrorResponse('Invalid payment status', 400));
  }

  let tripEntry;
  let paymentPosted;
  if (paymentStatus === PAYMENT_STATUS.UNPAID) {
    const { into, deliveryCharge } = req.body;
    if (into !== undefined || deliveryCharge !== undefined) {
      return next(new ErrorResponse('Those are only for marking an order paid', 400));
    }
  }

  if (paymentStatus === PAYMENT_STATUS.PAID) {
    // You can only be paid for something that was actually delivered.
    if (order.status !== ORDER_STATUS.DELIVERED) {
      return next(new ErrorResponse('Only delivered orders can be marked paid', 400));
    }
    // Without its delivery charge the net can't be known — the courier's invoice
    // is where both arrive together.
    if (order.courier && order.deliveryChargePaisa == null) {
      return next(new ErrorResponse("Record this parcel's payment on the courier's invoice", 400));
    }

    const { into, deliveryCharge, costAccount, confirmLargeTripCost } = req.body;
    if (into !== undefined && order.courier) {
      return next(
        new ErrorResponse("A courier's payment is recorded on its invoice or receipt", 400)
      );
    }
    if (
      (into !== undefined || deliveryCharge !== undefined) &&
      order.paymentStatus === PAYMENT_STATUS.PAID
    ) {
      return next(new ErrorResponse('This order is already marked paid', 400));
    }
    if (deliveryCharge !== undefined) {
      if (!order.selfDelivery) {
        return next(new ErrorResponse('Only a self delivery has a trip cost to add', 400));
      }
      if (order.deliveryChargePaisa != null) {
        return next(
          new ErrorResponse('The trip cost is already recorded — correct it on the order', 400)
        );
      }
      if (deliveryCharge > 0 && !costAccount) {
        return next(new ErrorResponse('Choose what the trip cost was paid from', 400));
      }
      assertTripCostSane(order, deliveryCharge, confirmLargeTripCost);
    }
    // Both accounts are checked before anything is posted.
    const money = into
      ? await resolveMoney(order.business, { account: into }, req.user)
      : undefined;
    const costFrom =
      deliveryCharge > 0
        ? await resolveMoney(order.business, { account: costAccount }, req.user)
        : undefined;
    if (deliveryCharge !== undefined) {
      tripEntry = await postTripCost(
        order,
        deliveryCharge,
        costFrom?.account,
        undefined,
        req.user.id
      );
    }

    // Post the courier's remittance once — Bank in, delivery fee expensed. The
    // delivery charge was already captured at delivery, so we reuse it here
    // rather than asking again.
    if (!order.paymentEntry) {
      const charge = fromPaisa(order.deliveryChargePaisa || 0);
      try {
        const entry = await selfDeliveryDeps.postRemittance(order, charge, req.user.id, {
          account: money?.account
        });
        if (entry) order.paymentEntry = paymentPosted = entry._id;
      } catch (err) {
        // No transactions here: take the trip cost back out, so a failed payment leaves nothing behind.
        if (tripEntry) await JournalEntry.deleteOne({ _id: tripEntry._id });
        throw err;
      }
    }
    // A counter sale is now paid in full — what the party page collected plus
    // whatever this entry just booked.
    if (!order.courier) order.paidPaisa = toPaisa(order.codAmount);
  } else if (order.courierSettlement) {
    // Paid on a courier invoice — unmarking one order would leave the money
    // booked against the courier but the order unpaid.
    return next(
      new ErrorResponse(
        "This order was paid on a courier's invoice. Reverse that invoice instead.",
        400
      )
    );
  } else if (!order.courier && !order.paymentEntry && order.paidPaisa > 0) {
    // Paid through the customer's own account, not this button — undoing it
    // here would leave that money booked but the order unpaid.
    return next(
      new ErrorResponse(
        "This order was paid from the customer's account. Record a refund on their page instead.",
        400
      )
    );
  } else if (order.paymentEntry) {
    // A counter sale: only the part this entry booked comes off what was paid.
    if (!order.courier) {
      const entry = await JournalEntry.findById(order.paymentEntry).select('lines');
      const bookedPaisa = (entry?.lines || []).reduce((s, l) => s + (l.debitPaisa || 0), 0);
      order.paidPaisa = Math.max(0, (order.paidPaisa || 0) - bookedPaisa);
    }
    // Reversing to unpaid unwinds the remittance, but the delivery charge stays
    // — it belongs to the delivery, not the payment.
    await reverseEntry(order.paymentEntry, {
      userId: req.user.id,
      memo: `Reverse COD — order ${order.orderNumber}`
    });
    order.paymentEntry = undefined;
  }

  if (order.paymentStatus !== paymentStatus) {
    logActivity(order, req.user, {
      kind: 'payment',
      text: paymentStatus === PAYMENT_STATUS.PAID ? 'Marked paid' : 'Marked unpaid',
      from: order.paymentStatus,
      to: paymentStatus
    });
  }
  order.paymentStatus = paymentStatus;
  order.updatedBy = req.user.id;
  try {
    await order.save();
  } catch (err) {
    // The order never said it was paid, so the money booked for it just now comes back out.
    const posted = [paymentPosted, tripEntry?._id].filter(Boolean);
    if (posted.length) await JournalEntry.deleteMany({ _id: { $in: posted } });
    throw err;
  }

  if (paymentStatus === PAYMENT_STATUS.PAID) {
    await notify({
      business: order.business,
      type: NOTIFICATION_TYPES.ORDER_PAID,
      title: `Order #${order.orderNumber} paid`,
      body: `Rs ${order.codAmount} received`,
      link: '/orders'
    });
  }

  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Correct (or add) what a self delivery's trip cost us. The new cost is posted, then the old entry reversed.
 * @route  POST /api/v1/orders/:id/trip-cost  (orders:update — scoped)
 */
export const correctTripCost = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const { deliveryCharge, costAccount, confirmLargeTripCost, reason } = req.body;

  if (!order.selfDelivery || order.status !== ORDER_STATUS.DELIVERED) {
    return next(new ErrorResponse('Only a delivered self delivery has a trip cost', 400));
  }
  if (deliveryCharge > 0 && !costAccount) {
    return next(new ErrorResponse('Choose what the trip cost was paid from', 400));
  }
  assertTripCostSane(order, deliveryCharge, confirmLargeTripCost);
  const lockedThrough = await latestLock(order.business);
  if (lockedThrough && new Date() <= lockedThrough) {
    return next(
      new ErrorResponse(
        `The books are locked through ${pakistanDay(lockedThrough)}. A correction is posted today, so it has to wait`,
        400
      )
    );
  }
  const from =
    deliveryCharge > 0
      ? await resolveMoney(order.business, { account: costAccount }, req.user)
      : undefined;

  const old = await findTripCostEntry(order);
  const was = fromPaisa(order.deliveryChargePaisa || 0);
  const made = [];
  try {
    const entry = await postTripCost(
      order,
      deliveryCharge,
      from?.account,
      reason.slice(0, 60),
      req.user.id
    );
    if (entry) made.push(entry._id);
    if (old) {
      const mirror = await reverseEntry(old._id, {
        userId: req.user.id,
        memo: `Trip cost corrected — order #${order.orderNumber} — ${reason}`
      });
      made.push(mirror._id);
    }
    logActivity(order, req.user, {
      kind: 'payment',
      text: `Trip cost corrected: ${reason}`.slice(0, 200),
      from: rupees(was),
      to: rupees(deliveryCharge)
    });
    order.updatedBy = req.user.id;
    await order.save();
  } catch (err) {
    if (made.length) await JournalEntry.deleteMany({ _id: { $in: made } });
    throw err;
  }
  res.status(200).json({ success: true, data: order });
});

/**
 * Run the normal status change for an order exactly as a person pressing the button would — same
 * checks, same books — and wait for its answer. The one place the courier's "delivered" / "returned"
 * becomes money, so it can never drift from what the button does.
 */
const changeStatusAsUser = (order, user, body) =>
  new Promise((resolve, reject) => {
    const res = {
      status() {
        return this;
      },
      json: resolve
    };
    updateOrderStatus({ user, resource: order, body }, res, reject);
  });

/**
 * @desc   Book, in one tap, the orders that were waiting for the courier to list their city and now can
 *         be. Each goes through the NORMAL dispatch-and-book path (same checks, same books), one at a
 *         time; an order that cannot be booked is reported and the rest carry on.
 * @route  POST /api/v1/orders/book-waiting  (orders:update — business must be in scope)
 */
export const bookWaitingOrders = asyncHandler(async (req, res) => {
  const { business, orderIds } = req.body;
  const results = [];

  for (const id of orderIds) {
    const order = await Order.findOne({ _id: id, business });
    const waiting = order?.awaitingCity;
    if (!order || !waiting?.openedAt || !BEFORE_DISPATCH.includes(order.status)) {
      results.push({ id, ok: false, reason: 'This order is not waiting for an open city' });
      continue;
    }
    try {
      await changeStatusAsUser(order, req.user, {
        status: ORDER_STATUS.DISPATCHED,
        courier: String(waiting.courier),
        bookWithCourier: true,
        note: `Booked once ${waiting.city} opened again`
      });
      results.push({ id, ok: true });
    } catch (err) {
      results.push({ id, ok: false, reason: err.message });
    }
  }

  res.status(200).json({
    success: true,
    data: { booked: results.filter(r => r.ok).length, results }
  });
});

/**
 * @desc   One tap for a batch: apply what the courier reports (delivered / returned) to every order
 *         that is marked ready to confirm. The courier's fee is filled in when it has reported one;
 *         left blank otherwise, so it is billed on the courier's invoice as before. An order that
 *         can not be confirmed is reported and the rest carry on.
 * @route  POST /api/v1/orders/confirm-courier  (orders:update — business must be in scope)
 */
export const confirmCourierStatus = asyncHandler(async (req, res) => {
  const { business, orderIds } = req.body;
  const results = [];
  for (const id of orderIds) {
    results.push(await confirmOneFromCourier({ id, business, user: req.user }));
  }

  res.status(200).json({
    success: true,
    data: { confirmed: results.filter(r => r.ok).length, results }
  });
});

/** A confirmation claimed longer ago than this is a crashed one, not one still running. */
const CONFIRM_LOCK_MS = 60_000;

/**
 * Apply what the courier reports (delivered / returned) to ONE order, through the normal status path, so
 * a person's tap and the automatic check can never drift apart. The order is claimed first in one
 * conditional write, so a tap and an automatic confirm racing for the same parcel can not both post its
 * sale. Never throws: the answer is `{ id, ok, status? | reason? }`. `auto` only changes the words on the
 * timeline; `user` is whoever the books should name (the signed-in person, or the one who turned the
 * automatic switch on).
 */
export const confirmOneFromCourier = async ({ id, business, user, auto = false }) => {
  const order = await Order.findOne(business ? { _id: id, business } : { _id: id });
  const kind = order?.courierBooking?.confirmable;
  if (!order || order.status !== ORDER_STATUS.DISPATCHED || !kind) {
    return {
      id,
      ok: false,
      reason: 'The courier has not reported this one as delivered or returned'
    };
  }

  const claim = await Order.updateOne(
    {
      _id: order._id,
      status: ORDER_STATUS.DISPATCHED,
      'courierBooking.confirmable': kind,
      $or: [
        { 'courierBooking.confirmClaimedAt': { $exists: false } },
        { 'courierBooking.confirmClaimedAt': { $lt: new Date(Date.now() - CONFIRM_LOCK_MS) } }
      ]
    },
    { $set: { 'courierBooking.confirmClaimedAt': new Date() } },
    { timestamps: false }
  );
  if (claim.modifiedCount !== 1) {
    return { id, ok: false, reason: 'This parcel is being confirmed right now' };
  }

  const fee =
    Math.round(((order.courierBooking.fee ?? 0) + (order.courierBooking.tax ?? 0)) * 100) / 100;
  try {
    await changeStatusAsUser(order, user, {
      status: kind,
      ...(fee > 0 ? { deliveryCharge: fee } : {}),
      note:
        (auto
          ? 'Marked automatically from the courier’s status'
          : 'Confirmed from the courier’s status') +
        // TCS's figure is delivery (fuel included, whole rupees) + sales tax — up to about a rupee under its statement.
        (fee > 0 && order.courierBooking.provider === 'tcs'
          ? ` · charge Rs ${fee} filled in from TCS (delivery incl. fuel + sales tax) — check it against TCS’s statement`
          : '')
    });
    await Order.updateOne(
      { _id: order._id },
      { $unset: { 'courierBooking.confirmable': 1, 'courierBooking.confirmClaimedAt': 1 } },
      { timestamps: false }
    );
    return { id, ok: true, status: kind };
  } catch (err) {
    await Order.updateOne(
      { _id: order._id },
      { $unset: { 'courierBooking.confirmClaimedAt': 1 } },
      { timestamps: false }
    );
    return { id, ok: false, reason: err.message };
  }
};

/**
 * @desc   Ask the courier about this one parcel right now and apply what it says — the same thing
 *         the 15-minute check does, on demand.
 * @route  POST /api/v1/orders/:id/courier-refresh  (orders:update — scoped)
 */
export const refreshCourierStatus = asyncHandler(async (req, res) => {
  const data = await refreshParcel(req.resource);
  res.status(200).json({ success: true, data });
});

/**
 * @desc   Check every dispatched courier parcel of the business now, instead of waiting for the next
 *         10-minute pass. Once a minute per business; never counts towards an automatic confirm.
 * @route  POST /api/v1/orders/courier-refresh-all  (orders:update — business must be in scope)
 */
export const refreshAllCouriers = asyncHandler(async (req, res) => {
  const data = await refreshBusinessParcels(req.body.business);
  res.status(200).json({ success: true, data });
});

/** Stamp parcels as printed (who, when) — the list shows "Printed" and filters "Not printed yet". */
const markBillsPrinted = (ids, userId) =>
  Order.updateMany(
    { _id: { $in: ids } },
    {
      $set: {
        'courierBooking.billPrinted': true,
        'courierBooking.billPrintedAt': new Date(),
        'courierBooking.billPrintedBy': userId
      }
    },
    { timestamps: false }
  );

/**
 * @desc   The airway bills of up to 100 ticked orders as ONE PDF, in the order ticked. A parcel the
 *         courier would not give a bill for is named in `X-Airway-Skipped`; the rest still print.
 * @route  POST /api/v1/orders/airway-bills  (orders:read — business must be in scope)
 */
export const printAirwayBills = asyncHandler(async (req, res) => {
  const { business, orderIds } = req.body;
  const { pdf, printed, skipped } = await airwayBillsFor({ business, orderIds });
  await markBillsPrinted(printed, req.user.id);

  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="airway-bills-${pakistanDay()}.pdf"`,
      'Access-Control-Expose-Headers': 'X-Airway-Skipped',
      'X-Airway-Skipped': skipped.map(s => `#${s.orderNumber}`).join(', ')
    })
    .send(pdf);
});

/**
 * @desc   The courier's airway bill (a PDF) for an order booked through its service. Fetched by the
 *         server with the saved key, so the key never reaches the browser.
 * @route  GET /api/v1/orders/:id/airway-bill  (orders:read — scoped)
 */
export const getAirwayBill = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const tracking = order.courierBooking?.trackingNumber;
  if (!tracking || !order.courier) {
    return next(new ErrorResponse('This order was not booked through a courier service', 400));
  }
  const { api } = await adapterFor(order.courier, { requireEnabled: false });
  const pdf = await api.airwayBill([tracking]);
  await markBillsPrinted([order._id], req.user.id);
  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="airway-bill-${tracking}.pdf"`
    })
    .send(pdf);
});

/**
 * @desc   What the courier would receive if this order were booked now — the article line, the remarks,
 *         the amount, the city — and every problem in plain words. Sends and saves nothing.
 * @route  GET /api/v1/orders/:id/parcel-preview?courier=&remarks=  (orders:update — scoped)
 */
export const getParcelPreview = asyncHandler(async (req, res, next) => {
  if (!req.query.courier) return next(new ErrorResponse('Choose the courier first', 400));
  const courier = await resolveCourier(req.resource.business, req.query.courier);
  const data = await previewParcel(req.resource, courier, {
    remarks: typeof req.query.remarks === 'string' ? req.query.remarks : undefined
  });
  res.status(200).json({ success: true, data });
});

/**
 * @desc   Parcels already made on the courier's site for this order's customer — to pick one
 *         instead of pasting a tracking number.
 * @route  GET /api/v1/orders/:id/courier-parcels?courier=  (orders:read — scoped)
 */
export const getCourierParcels = asyncHandler(async (req, res, next) => {
  if (!req.query.courier) return next(new ErrorResponse('Choose the courier first', 400));
  const courier = await resolveCourier(req.resource.business, req.query.courier);
  const data = await findUnbookedFor(req.resource, courier);
  res.status(200).json({ success: true, count: data.length, data });
});

/**
 * @desc   One load sheet (PDF) for the parcels being handed to the rider.
 * @route  POST /api/v1/orders/load-sheet  (orders:read — business must be in scope)
 */
export const getLoadSheet = asyncHandler(async (req, res, next) => {
  const { business, courier, orderIds } = req.body;
  const orders = await Order.find({ _id: { $in: orderIds }, business, courier }).select(
    'courierBooking.trackingNumber'
  );
  const numbers = orders.map(o => o.courierBooking?.trackingNumber).filter(Boolean);
  if (!numbers.length) {
    return next(new ErrorResponse('None of these orders was booked through that courier', 400));
  }
  const { api } = await adapterFor(courier, { requireEnabled: false });
  const pdf = await api.loadSheet(numbers);
  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="load-sheet.pdf"'
    })
    .send(pdf);
});

/**
 * @desc   Cancel a parcel at the courier before it is picked up. If the courier refuses (already
 *         picked up), nothing here changes. Then, by choice:
 *           reopen: true  — the order goes back to **Confirmed** with its tracking cleared and its stock
 *                           still held, so a wrong slip is fixed on the order and booked again;
 *           otherwise     — the order is **returned** with no charge (the goods never left, so stock
 *                           goes back), through the normal status path.
 * @route  POST /api/v1/orders/:id/courier-cancel  (orders:update — scoped)  body: { reopen? }
 */
/** PostEx's history code for "Booking Cancelled by Merchant". */
const CANCELLED_CODE = '0002';

export const cancelCourierParcel = asyncHandler(async (req, res, next) => {
  const order = req.resource;
  const tracking = order.courierBooking?.trackingNumber;
  if (!tracking || !order.courier || order.status !== ORDER_STATUS.DISPATCHED) {
    return next(
      new ErrorResponse(
        'Only a dispatched parcel booked through a courier can be cancelled there',
        400
      )
    );
  }
  const { api } = await adapterFor(order.courier, { requireEnabled: false });
  // A second try after the first one half-worked must not fail on "already cancelled".
  const known = await api.track(tracking).catch(() => null);
  const alreadyCancelled = known?.history?.at(-1)?.code === CANCELLED_CODE;
  if (!alreadyCancelled) await api.cancel(tracking);

  if (req.body?.reopen === true) {
    // Dispatching posted nothing and the stock is held the same before and after it, so undoing it
    // is just the order's own fields; the COD follows the advance again once it is not frozen.
    // The parcel never left: its pieces are back on the shelf and held for this order again.
    await undoShipOrderStock(order);
    order.status = ORDER_STATUS.CONFIRMED;
    order.dispatchedAt = undefined;
    order.trackingId = undefined;
    order.attemptsTracked = false;
    order.courierBooking = undefined;
    order.updatedBy = req.user.id;
    order.$locals.statusNote = 'Parcel cancelled at the courier before pickup — back to Confirmed';
    await order.save();
    return res.status(200).json({ success: true, data: order });
  }

  const data = await changeStatusAsUser(order, req.user, {
    status: ORDER_STATUS.RETURNED,
    deliveryCharge: 0,
    note: 'Parcel cancelled at the courier before pickup'
  });
  // The courier will not report on a cancelled parcel, so say so here rather than leave "Unbooked".
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        'courierBooking.courierStatus': 'Cancelled',
        'courierBooking.courierStatusAt': new Date()
      },
      $unset: { 'courierBooking.confirmable': 1 }
    },
    { timestamps: false }
  );
  res.status(200).json(data);
});

/**
 * @desc   The names already used as "delivered by" in a business — so a name is picked, not
 *         retyped three different ways. Newest first.
 * @route  GET /api/v1/orders/deliverers?business=  (orders:read — scoped)
 */
export const getDeliverers = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  const allowed = req.accessFilter?.business?.$in;
  if (allowed && !allowed.map(String).includes(String(business))) {
    return next(new ErrorResponse('Business not found', 404));
  }
  const rows = await Order.aggregate([
    {
      $match: { business: new mongoose.Types.ObjectId(String(business)), deliveredBy: { $gt: '' } }
    },
    { $group: { _id: '$deliveredBy', last: { $max: '$createdAt' } } },
    { $sort: { last: -1 } },
    { $limit: 20 }
  ]);
  res.status(200).json({ success: true, data: rows.map(r => r._id) });
});

/** A business's phrases, one of each (letter case ignored), in the order given. */
const uniquePhrases = list => {
  const seen = new Set();
  return list.filter(p => {
    const key = p.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * @desc   The business's own one-tap courier requests (the built-in ones live in the app).
 * @route  GET /api/v1/orders/phrases?business=  (orders:read — scoped)
 */
export const getRequestPhrases = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  const allowed = req.accessFilter?.business?.$in;
  if (allowed && !allowed.map(String).includes(String(business))) {
    return next(new ErrorResponse('Business not found', 404));
  }
  const found = mongoose.isValidObjectId(business)
    ? await Business.findById(business).select('requestPhrases')
    : null;
  if (!found) return next(new ErrorResponse('Business not found', 404));
  res.status(200).json({ success: true, data: found.requestPhrases ?? [] });
});

/**
 * @desc   Replace the business's own one-tap courier requests (add, remove, reorder in one save).
 * @route  PUT /api/v1/orders/phrases  (orders:update — business must be in scope)
 */
export const setRequestPhrases = asyncHandler(async (req, res, next) => {
  const phrases = uniquePhrases(req.body.phrases);
  const result = await Business.updateOne(
    { _id: req.body.business },
    { $set: { requestPhrases: phrases } }
  );
  if (!result.matchedCount) return next(new ErrorResponse('Business not found', 404));
  res.status(200).json({ success: true, data: phrases });
});

/**
 * @desc   Today's parcel numbers for the Orders screen: dispatched today, delivered today,
 *         pending now, and every status's count.
 * @route  GET /api/v1/orders/summary?business=  (orders:read — scoped)
 */
export const getOrderSummary = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  const allowed = req.accessFilter?.business?.$in;
  // Outside your scope is indistinguishable from not existing (root CLAUDE.md §6).
  if (allowed && !allowed.map(String).includes(String(business))) {
    return next(new ErrorResponse('Business not found', 404));
  }
  res.status(200).json({ success: true, data: await orderSummary(business) });
});

/**
 * @desc   The parcels the courier reports as delivered / returned, waiting for a person's tap —
 *         what the one-tap confirm screen lists, with the fee that will be filled in.
 * @route  GET /api/v1/orders/courier-ready?business=  (orders:read — scoped)
 */
export const getCourierReady = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  const allowed = req.accessFilter?.business?.$in;
  if (allowed && !allowed.map(String).includes(String(business))) {
    return next(new ErrorResponse('Business not found', 404));
  }
  const orders = await Order.find({
    business,
    status: ORDER_STATUS.DISPATCHED,
    'courierBooking.confirmable': { $exists: true }
  })
    .select('orderNumber customerName city trackingId codAmount courierBooking')
    .sort('courierBooking.courierStatusAt')
    .limit(100)
    .lean();

  const data = orders.map(o => ({
    _id: o._id,
    orderNumber: o.orderNumber,
    customerName: o.customerName,
    city: o.city,
    trackingId: o.trackingId,
    codAmount: o.codAmount,
    kind: o.courierBooking.confirmable,
    courierStatus: o.courierBooking.courierStatus,
    // The same sum the confirm fills in, so the screen shows exactly what will be booked.
    fee: Math.round(((o.courierBooking.fee ?? 0) + (o.courierBooking.tax ?? 0)) * 100) / 100
  }));
  res.status(200).json({ success: true, count: data.length, data });
});

/**
 * @desc   The last price a product/variant sold at, to prefill the form.
 * @route  GET /api/v1/orders/price-hint?product=&variantId=  (orders:read — scoped)
 */
export const getPriceHint = asyncHandler(async (req, res) => {
  const { product, variantId } = req.query;
  if (!product || !variantId) {
    return res.status(200).json({ success: true, data: { lastPrice: null } });
  }

  const order = await Order.findOne({
    ...req.accessFilter,
    'items.product': product,
    'items.variantId': variantId
  })
    .sort('-createdAt')
    .select('items');

  const line = order?.items.find(
    i => String(i.product) === String(product) && String(i.variantId) === String(variantId)
  );

  res.status(200).json({ success: true, data: { lastPrice: line ? line.unitPrice : null } });
});

/** Where money came from / went, resolved for this order's business. */
const orderMoney = (order, req) =>
  resolveMoney(order.business, { account: req.body.account }, req.user);

/**
 * @desc   The customer sent money (a payment screenshot). Before dispatch it
 *         lowers the COD; after, the COD is fixed and it becomes a refund due.
 * @route  POST /api/v1/orders/:id/advances  (orders:update — scoped)
 */
export const addOrderAdvance = asyncHandler(async (req, res) => {
  const order = req.resource;
  const money = await orderMoney(order, req);
  const { amount, date, note } = req.body;
  await recordAdvance(order, { amount, money, date, note, userId: req.user.id });
  res.status(201).json({ success: true, data: order });
});

/**
 * @desc   Money paid back to the customer — at most what is due.
 * @route  POST /api/v1/orders/:id/refunds  (orders:update — scoped)
 */
export const addOrderRefund = asyncHandler(async (req, res) => {
  const order = req.resource;
  const money = await orderMoney(order, req);
  const { amount, date, note, early, reason, dropExchange } = req.body;
  await recordRefund(order, {
    amount,
    money,
    date,
    note,
    userId: req.user.id,
    user: req.user,
    early,
    reason,
    dropExchange
  });
  res.status(201).json({ success: true, data: order });
});

/**
 * @desc   Remove an advance or refund entered by mistake (its entry is reversed).
 * @route  DELETE /api/v1/orders/:id/customer-money/:rowId  (orders:update — scoped)
 */
export const deleteOrderMoney = asyncHandler(async (req, res) => {
  const order = req.resource;
  await removeCustomerMoney(order, req.params.rowId, req.user.id);
  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   What taking this order back would do — the entries reversed, the stock moved, the money effect — and why
 *         it can not be done if it can not. Posts nothing.
 * @route  GET /api/v1/orders/:id/void-preview  (orders:delete — scoped)
 */
export const getVoidPreview = asyncHandler(async (req, res) => {
  const data = await planVoid(req.resource);
  res.status(200).json({ success: true, data });
});

/**
 * @desc   Take an order back as recorded by mistake: every entry it made is reversed, its stock is put right and
 *         it stays on file as Voided, with the reason. Never a delete (utils/voidOrder.js).
 * @route  POST /api/v1/orders/:id/void  (orders:delete — scoped)
 */
export const voidOrderById = asyncHandler(async (req, res) => {
  const order = await voidOrder(req.resource, { reason: req.body.reason, userId: req.user.id });
  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   The other sizes of one line's article, to choose the size that really went out. Free to sell is a count;
 *         no price or cost is returned, so a person who changes orders needs no Stock access to pick one.
 * @route  GET /api/v1/orders/:id/size-options?line=  (orders:update — scoped)
 */
export const getSizeOptions = asyncHandler(async (req, res) => {
  const data = await sizeOptionsFor(req.resource, req.query.line);
  res.status(200).json({ success: true, data });
});

/**
 * @desc   What "sent a different size" would do, without doing it. The cost change is shown only to someone who may
 *         see costs.
 * @route  GET /api/v1/orders/:id/sent-size-preview?line=&variantId=&quantity=  (orders:update — scoped)
 */
export const getSentSizePreview = asyncHandler(async (req, res) => {
  const data = await sentSizePreview(req.resource, req.query, {
    canSeeCost: userCan(req.user, 'costs', 'read')
  });
  res.status(200).json({ success: true, data });
});

/**
 * @desc   The order went out in a different size than it says: make it say the size sent (utils/sentSize.js).
 * @route  POST /api/v1/orders/:id/sent-size  (orders:update — scoped)
 */
export const sentDifferentSize = asyncHandler(async (req, res) => {
  const order = await changeSentSize(req.resource, req.body, req.user.id);
  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Keep a cancelled/returned order's refund due as credit on the customer's khata.
 * @route  POST /api/v1/orders/:id/credit  (orders:update — scoped)
 */
export const keepOrderCredit = asyncHandler(async (req, res) => {
  const order = req.resource;
  await keepAsCredit(order, {
    amount: req.body.amount,
    userId: req.user.id,
    user: req.user,
    early: req.body.early,
    reason: req.body.reason
  });
  res.status(201).json({ success: true, data: order });
});

/**
 * @desc   Add a material/labor cost to a custom order
 * @route  POST /api/v1/orders/:id/custom-cost
 */
export const addCustomCost = asyncHandler(async (req, res, next) => {
  const order = req.resource;

  if (!BEFORE_DISPATCH.includes(order.status)) {
    return next(new ErrorResponse('Costs can only be added before the order is dispatched', 400));
  }

  const { description, amount, account, party, material, materialQty } = req.body;
  if (material) {
    await recordCustomCostFromMaterial(order, material, materialQty, req.user.id);
  } else {
    const payee = mongoose.isValidObjectId(party)
      ? await Party.findOne({ _id: party, business: order.business, type: PARTY_TYPES.SUPPLIER })
      : null;
    if (!payee) {
      return next(new ErrorResponse('Choose who you paid — a supplier of this business', 400));
    }
    const money = await resolveMoney(order.business, { account }, req.user);
    await recordCustomCost(order, description, toPaisa(amount), money, req.user.id, payee);
    // A cost: the line carries the amount, so the timeline hides it from people who may not see costs.
    logActivity(order, req.user, {
      kind: 'cost',
      text: `Custom cost added: ${description} — ${rupees(amount)}`
    });
  }
  if (material) logActivity(order, req.user, { kind: 'cost', text: 'Material cost added' });
  await order.save();

  res.status(200).json({ success: true, data: order });
});

/**
 * @desc   Remove a material/labor cost logged by mistake
 * @route  DELETE /api/v1/orders/:id/custom-cost/:costId
 */
export const deleteCustomCost = asyncHandler(async (req, res, next) => {
  const order = req.resource;

  if (!BEFORE_DISPATCH.includes(order.status)) {
    return next(new ErrorResponse('Costs can only be removed before the order is dispatched', 400));
  }

  await removeCustomCost(order, req.params.costId, req.user.id);
  logActivity(order, req.user, { kind: 'cost', text: 'Custom cost removed' });
  await order.save();

  res.status(200).json({ success: true, data: order });
});
