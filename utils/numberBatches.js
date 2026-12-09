import ProductionBatch from '../models/ProductionBatch.js';
import Business from '../models/Business.js';
import Counter from '../models/Counter.js';

const pad = n => String(n).padStart(4, '0');

/**
 * One-off: number the batches made before batch numbers existed, per business, oldest first, continuing after the highest
 * number already in use. Raises the counter with `$max` before writing, and writes only a batch that still has no number, so a
 * batch made while this runs is never given a number twice; if one slipped in between, running it again finishes the rest. Delete this (and the script) in the next PR.
 */
export const numberBatches = async ({ apply = false } = {}) => {
  const businessIds = await ProductionBatch.distinct('business', {
    batchNumber: { $exists: false }
  });
  const out = [];
  for (const businessId of businessIds) {
    const all = await ProductionBatch.find({ business: businessId })
      .sort({ createdAt: 1, _id: 1 })
      .select('batchNumber')
      .lean();
    let highest = all.reduce((m, b) => Math.max(m, Number(b.batchNumber) || 0), 0);
    const todo = all.filter(b => !b.batchNumber);
    const first = highest + 1;
    const plan = todo.map(b => ({ _id: b._id, batchNumber: pad((highest += 1)) }));
    if (apply) {
      // The counter goes up first, so a batch started while this runs takes a number after the ones written here.
      await Counter.updateOne(
        { _id: `batch:${businessId}` },
        { $max: { seq: highest } },
        { upsert: true }
      );
      for (const p of plan) {
        await ProductionBatch.updateOne(
          { _id: p._id, batchNumber: { $exists: false } },
          { $set: { batchNumber: p.batchNumber } }
        );
      }
    }
    const business = await Business.findById(businessId).select('name').lean();
    out.push({
      business: String(businessId),
      name: business?.name ?? String(businessId),
      count: plan.length,
      from: pad(first),
      to: pad(highest)
    });
  }
  return { businesses: out };
};
