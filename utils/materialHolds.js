import mongoose from 'mongoose';
import ProductionBatch from '../models/ProductionBatch.js';
import { roundQty } from './materials.js';

/**
 * What open (draft) batches will take from the material store. **Shown, not held** (§10.2d): a draft is an estimate
 * and people leave drafts open, so closing stays first come, first served, all or nothing. Never stored, so it cannot
 * drift.
 */
const toId = id => new mongoose.Types.ObjectId(String(id));

const draftUse = (businesses, materialIds, exceptBatch) => [
  {
    $match: {
      business: { $in: businesses.map(toId) },
      status: 'open',
      ...(exceptBatch ? { _id: { $ne: toId(exceptBatch) } } : {})
    }
  },
  { $unwind: '$lines' },
  { $unwind: '$lines.costLines' },
  { $match: { 'lines.costLines.material': { $in: materialIds.map(toId) } } }
];

/** `Map<materialId, quantity>` for the given materials, in one aggregation. */
export const onDraftsFor = async (businesses, materialIds, { exceptBatch } = {}) => {
  if (!materialIds.length) return new Map();
  const rows = await ProductionBatch.aggregate([
    ...draftUse(businesses, materialIds, exceptBatch),
    {
      $group: {
        _id: '$lines.costLines.material',
        qty: { $sum: '$lines.costLines.materialQty' }
      }
    }
  ]);
  return new Map(rows.map(r => [String(r._id), roundQty(r.qty)]));
};

const SHOWN = 10;

/** The draft batches using one material, newest first: at most ten, and how many more. */
export const draftBatchesFor = async (business, materialId) => {
  const rows = await ProductionBatch.aggregate([
    ...draftUse([business], [materialId]),
    {
      $group: {
        _id: '$_id',
        batchNumber: { $first: '$batchNumber' },
        product: { $first: '$product' },
        createdAt: { $first: '$createdAt' },
        qty: { $sum: '$lines.costLines.materialQty' }
      }
    },
    { $sort: { createdAt: -1, _id: -1 } },
    { $lookup: { from: 'products', localField: 'product', foreignField: '_id', as: 'product' } }
  ]);
  return {
    batches: rows.slice(0, SHOWN).map(r => ({
      _id: r._id,
      batchNumber: r.batchNumber,
      productName: r.product[0]?.name,
      qty: roundQty(r.qty)
    })),
    more: Math.max(0, rows.length - SHOWN)
  };
};
