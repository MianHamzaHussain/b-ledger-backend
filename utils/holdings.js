import mongoose from 'mongoose';
import JournalEntry from '../models/JournalEntry.js';
import Material from '../models/Material.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { CODES, accountByCode } from './chartOfAccounts.js';
import { moneySummary } from './cashbook.js';
import { partyLedgerReport } from './reports.js';
import { JOURNAL_SOURCES, ORDER_STATUS } from './constants.js';

/**
 * "Where your money is": what the business holds today, with the part that was entered as opening said apart
 * (backend §10.20). Always today: the stock list has no history.
 */

const toId = id => new mongoose.Types.ObjectId(String(id));
const paisaOf = field => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });

/** Pieces on the shelf (free + held for orders, never below zero) and their value at cost price. */
export const shelfStock = async business => {
  const [row] = await Product.aggregate([
    { $match: { business: toId(business) } },
    { $unwind: '$variants' },
    {
      $project: {
        onShelf: {
          $max: [0, { $add: ['$variants.stock', { $ifNull: ['$variants.reserved', 0] }] }]
        },
        costPaisa: paisaOf('$variants.costPrice')
      }
    },
    {
      $group: {
        _id: null,
        pieces: { $sum: '$onShelf' },
        totalPaisa: { $sum: { $multiply: ['$onShelf', '$costPaisa'] } }
      }
    }
  ]);
  return { pieces: row?.pieces ?? 0, totalPaisa: row?.totalPaisa ?? 0 };
};

/** Parcels sent and not yet delivered: off the shelf, not yet sold. Valued at the cost saved on the order. */
export const onTheWayToCustomers = async business => {
  const [row] = await Order.aggregate([
    { $match: { business: toId(business), status: ORDER_STATUS.DISPATCHED } },
    { $unwind: '$items' },
    {
      $group: {
        _id: null,
        pieces: { $sum: '$items.quantity' },
        costPaisa: {
          $sum: { $multiply: ['$items.quantity', paisaOf('$items.unitCost')] }
        }
      }
    }
  ]);
  return { pieces: row?.pieces ?? 0, costPaisa: row?.costPaisa ?? 0 };
};

const materialsValue = async business => {
  const [row] = await Material.aggregate([
    { $match: { business: toId(business) } },
    { $group: { _id: null, totalPaisa: { $sum: '$valuePaisa' } } }
  ]);
  return row?.totalPaisa ?? 0;
};

/** Debit − credit of each of these accounts, one aggregation. */
const balancesOf = async (business, accountIds) => {
  const rows = await JournalEntry.aggregate([
    { $match: { business: toId(business), 'lines.account': { $in: accountIds } } },
    { $unwind: '$lines' },
    { $match: { 'lines.account': { $in: accountIds } } },
    {
      $group: {
        _id: '$lines.account',
        net: { $sum: { $subtract: ['$lines.debitPaisa', '$lines.creditPaisa'] } }
      }
    }
  ]);
  const map = new Map(rows.map(r => [String(r._id), r.net]));
  return id => map.get(String(id)) ?? 0;
};

/**
 * What was entered as opening, by what it was for. Signed (credit − debit on Opening balances): a corrected or
 * taken-back batch reverses its entry and posts a new one, so only the signed sum counts each opening once.
 */
export const openingByKind = async (business, openingAccountId) => {
  const entries = await JournalEntry.find({
    business: toId(business),
    'lines.account': openingAccountId
  })
    .select('source.kind reversalOf lines.account lines.debitPaisa lines.creditPaisa')
    .lean();

  const out = { stock: 0, materials: 0, toGet: 0, toGive: 0, other: 0 };
  for (const entry of entries) {
    const net = entry.lines
      .filter(l => String(l.account) === String(openingAccountId))
      .reduce((s, l) => s + (l.creditPaisa || 0) - (l.debitPaisa || 0), 0);
    const kind = entry.source?.kind;
    if (kind === JOURNAL_SOURCES.BATCH) out.stock += net;
    else if (kind === JOURNAL_SOURCES.MATERIAL) out.materials += net;
    else if (kind === JOURNAL_SOURCES.OPENING) {
      // A person's opening balance: credit on Opening = they owed us; debit = we owed them. A reversal mirrors the
      // original, so it takes away from the original's side.
      const originalNet = entry.reversalOf ? -net : net;
      const side = originalNet >= 0 ? 'toGet' : 'toGive';
      out[side] += entry.reversalOf ? -Math.abs(net) : Math.abs(net);
    } else out.other += net;
  }
  return out;
};

export const holdings = async (business, { mayCost, mayMoney, user }) => {
  const [opening, resellers, fixed, depreciation] = await Promise.all(
    [
      CODES.OPENING_BALANCES,
      CODES.GOODS_ON_APPROVAL,
      CODES.FIXED_ASSETS,
      CODES.ACCUMULATED_DEPRECIATION
    ].map(code => accountByCode(business, code))
  );

  const [shelf, onTheWay, materialsTotal, balance, parties, openings, money] = await Promise.all([
    shelfStock(business),
    onTheWayToCustomers(business),
    materialsValue(business),
    balancesOf(business, [resellers._id, fixed._id, depreciation._id]),
    partyLedgerReport(business),
    openingByKind(business, opening._id),
    mayMoney ? moneySummary(business, user) : null
  ]);

  const stockBlock = {
    pieces: shelf.pieces,
    ...(mayCost
      ? {
          totalPaisa: shelf.totalPaisa,
          openingPaisa: openings.stock,
          restPaisa: shelf.totalPaisa - openings.stock
        }
      : {})
  };

  return {
    ...(money
      ? {
          money: {
            cashPaisa: money.cashPaisa,
            bankPaisa: money.bankPaisa,
            walletPaisa: money.walletPaisa,
            withCouriersPaisa: money.courierHeldPaisa
          }
        }
      : {}),
    stock: stockBlock,
    onTheWay: {
      pieces: onTheWay.pieces,
      ...(mayCost ? { costPaisa: onTheWay.costPaisa } : {})
    },
    ...(mayCost
      ? {
          materials: {
            totalPaisa: materialsTotal,
            openingPaisa: openings.materials,
            restPaisa: materialsTotal - openings.materials
          },
          withResellersPaisa: balance(resellers._id),
          fixedAssets: {
            costPaisa: balance(fixed._id),
            depreciationPaisa: -balance(depreciation._id),
            bookValuePaisa: balance(fixed._id) + balance(depreciation._id)
          }
        }
      : {}),
    toGetPaisa: parties.receivablePaisa,
    toGivePaisa: parties.payablePaisa,
    // The total would give the stock and material opening away, so it is a cost figure too.
    opening: {
      toGetPaisa: openings.toGet,
      toGivePaisa: openings.toGive,
      ...(mayCost
        ? {
            stockPaisa: openings.stock,
            materialsPaisa: openings.materials,
            otherPaisa: openings.other,
            totalPaisa:
              openings.stock +
              openings.materials +
              openings.toGet -
              openings.toGive +
              openings.other
          }
        : {})
    }
  };
};
