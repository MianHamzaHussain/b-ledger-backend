import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import {
  invoiceMoneyAccount,
  listCourierInvoices,
  openCourierItems,
  recordCourierInvoice,
  recordInvoiceMoney
} from '../utils/courierInvoice.js';
import { toPaisa, fromPaisa } from '../utils/money.js';
import { PARTY_TYPES } from '../utils/constants.js';

const rupees = paisa => fromPaisa(paisa);

/** The party must be a courier — invoices and open parcels mean nothing otherwise. */
const assertCourier = party => {
  if (party.type !== PARTY_TYPES.COURIER) {
    throw new ErrorResponse('Only a courier sends invoices', 400);
  }
};

/**
 * @desc   What is still open with a courier: parcels whose COD it hasn't paid,
 *         and parcels whose delivery / return charge it hasn't billed yet.
 * @route  GET /api/v1/parties/:id/courier-items  (journal:read — scoped)
 */
export const getCourierItems = asyncHandler(async (req, res) => {
  const courier = req.resource;
  assertCourier(courier);
  const items = await openCourierItems(courier.business, courier._id);
  res.status(200).json({
    success: true,
    data: {
      defaultMoneyAccount: courier.defaultMoneyAccount ?? null,
      items: items.map(i => ({
        ...i,
        cod: i.cod && {
          cod: rupees(i.cod.codPaisa),
          withholdingTax: rupees(i.cod.whtPaisa),
          salesTax: rupees(i.cod.salesTaxPaisa),
          net: rupees(i.cod.netPaisa)
        }
      }))
    }
  });
});

/**
 * @desc   Record a courier invoice: the CODs it paid, the charges it billed per
 *         parcel, and what actually arrived (which may be nothing — a week where
 *         the courier only deducted charges).
 * @route  POST /api/v1/parties/:id/courier-invoices  (journal:create — scoped)
 */
export const createCourierInvoice = asyncHandler(async (req, res) => {
  const courier = req.resource;
  assertCourier(courier);
  const { invoiceNumber, invoiceDate, account, cod = [], charges = [], memo } = req.body;
  const receivedPaisa = toPaisa(Number(req.body.received) || 0);
  // Courier money always goes into the courier's own wallet; another account is refused.
  const money =
    receivedPaisa > 0 || account ? await invoiceMoneyAccount(courier, account, req.user.id) : null;

  const result = await recordCourierInvoice({
    courier,
    invoiceNumber,
    invoiceDate,
    money,
    receivedPaisa,
    codOrderIds: cod,
    charges,
    memo,
    userId: req.user.id
  });

  res.status(201).json({
    success: true,
    data: {
      invoice: result.invoice,
      expected: rupees(result.expectedPaisa),
      received: rupees(result.receivedPaisa),
      difference: rupees(result.differencePaisa),
      codCount: result.codCount,
      chargeCount: result.chargeCount
    }
  });
});

/**
 * @desc   A courier's past invoices, newest first, each with what it expected, what arrived and where — and whether the
 *         money for its parcels was never recorded.
 * @route  GET /api/v1/parties/:id/courier-invoices  (journal:read — scoped)
 */
export const getCourierInvoices = asyncHandler(async (req, res) => {
  const courier = req.resource;
  assertCourier(courier);
  const { page, limit } = req.query;
  const { total, rows } = await listCourierInvoices({ courier, page, limit });
  res.status(200).json({
    success: true,
    count: rows.length,
    total,
    pagination: page * limit < total ? { next: { page: page + 1, limit } } : {},
    data: rows
  });
});

/**
 * @desc   Money that arrived for an invoice that never said where it went ("Money arrived"). Once only per `clientRef`.
 * @route  POST /api/v1/parties/:id/courier-invoices/:invoiceId/money  (journal:create — scoped)
 */
export const addInvoiceMoney = asyncHandler(async (req, res) => {
  const courier = req.resource;
  assertCourier(courier);
  const { amount, account, date, clientRef, allowOver } = req.body;
  const out = await recordInvoiceMoney({
    courier,
    invoiceId: req.params.invoiceId,
    amountPaisa: toPaisa(amount),
    account,
    date,
    clientRef,
    allowOver,
    userId: req.user.id,
    user: req.user
  });
  res.status(out.repeated ? 200 : 201).json({
    success: true,
    data: {
      received: rupees(out.invoice.receivedPaisa),
      expected: rupees(out.invoice.expectedPaisa),
      entry: out.entry?._id ?? null
    }
  });
});
