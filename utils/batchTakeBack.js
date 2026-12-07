import ProductionBatch from '../models/ProductionBatch.js';
import Product from '../models/Product.js';
import Material from '../models/Material.js';
import MaterialMove from '../models/MaterialMove.js';
import JournalEntry from '../models/JournalEntry.js';
import Account from '../models/Account.js';
import Party from '../models/Party.js';
import ErrorResponse from './errorResponse.js';
import { latestLock, reverseEntry } from './ledger.js';
import { putBackMaterial } from './materials.js';
import { batchDeps } from './batchMoney.js';
import { fromPaisa, toPaisa } from './money.js';
import { pakistanDay } from './pakistanDay.js';
import { JOURNAL_SOURCES } from './constants.js';

/**
 * Taking back a closed batch that was entered by mistake (a wrong size or article) — never a delete, the batch stays with
 * who took it back and why. It undoes exactly what closing did, and is allowed only while every piece is still free to sell:
 *   1. every entry the batch made (the close, any corrected close, any true-up) is reversed, dated today;
 *   2. each size loses the batch's pieces and the value they carried (the same arithmetic as undoing a goods receipt);
 *   3. material the batch took goes back to the store;
 *   4. the article and its sale price stay.
 *
 * Everything that can be refused is checked first (`takeBackRefusal`). The database has no transactions, so the work is
 * claimed in one conditional write (`correctingAt`, stale after 10 minutes) and, if a step fails, undone by hand.
 */

const CLAIM_STALE_MS = 10 * 60 * 1000;
const TRUE_UP_MEMO = /^Cost correction on units already sold/;

const articleOf = prod => (prod ? `${prod.name} (${prod.articleNumber})` : 'production');

const claimedRecently = batch =>
  batch.correctingAt && new Date(batch.correctingAt).getTime() > Date.now() - CLAIM_STALE_MS;

/** The entries this batch made that nothing has reversed yet (a reversal is not an original). */
export const batchEntriesToReverse = async batch => {
  const found = await JournalEntry.find({
    business: batch.business,
    'source.kind': JOURNAL_SOURCES.BATCH,
    'source.ref': String(batch._id),
    reversalOf: { $exists: false }
  }).sort({ createdAt: 1 });
  if (!found.length) return [];
  const done = new Set(
    (
      await JournalEntry.find({ reversalOf: { $in: found.map(e => e._id) } }).select('reversalOf')
    ).map(r => String(r.reversalOf))
  );
  return found.filter(e => !done.has(String(e._id)));
};

const goneRefusal = (line, stock) =>
  stock < 0
    ? `${line.variantLabel}: all ${line.quantity} are sold or on orders, and it is ${-stock} short — correct the quantity instead`
    : `${line.quantity - stock} of these ${line.variantLabel} pieces are sold or on orders — correct the quantity instead`;

/** The first reason this batch can not be taken back, in plain words, or null. Reads only. */
export const takeBackRefusal = async (batch, product, entries, { ignoreClaim = false } = {}) => {
  if (batch.status === 'taken-back') return 'This batch was already taken back';
  if (batch.status !== 'closed') return 'A draft batch is simply deleted — nothing was posted';
  if (!ignoreClaim && claimedRecently(batch))
    return 'This batch is being changed right now — try again in a moment';
  if (batch.sourceVariantId) return "A stitched batch can't be taken back yet";
  if (!product) return 'The article of this batch is no longer there';

  for (const line of batch.lines) {
    const variant = product.variants.id(line.variantId);
    if (!variant) return `${line.variantLabel} is no longer on the article`;
    if (variant.stock < line.quantity) return goneRefusal(line, variant.stock);
  }
  if (entries.some(e => TRUE_UP_MEMO.test(e.memo || ''))) {
    return 'Some of this batch was sold — correct it instead';
  }
  const lockedThrough = await latestLock(batch.business);
  if (lockedThrough && new Date() <= lockedThrough) {
    return `The books are locked through ${pakistanDay(lockedThrough)}. Taking a batch back is posted today, so it has to wait`;
  }
  return null;
};

/** What taking it back would do, as plain facts the screen turns into sentences. Posts nothing. */
export const planTakeBack = async batch => {
  const product = await Product.findOne({ _id: batch.product, business: batch.business });
  const entries = batch.status === 'closed' ? await batchEntriesToReverse(batch) : [];
  const refusal = await takeBackRefusal(batch, product, entries);
  if (refusal) return { refusal };

  const sizes = batch.lines.map(line => {
    const stockNow = product.variants.id(line.variantId).stock;
    return {
      variantLabel: line.variantLabel,
      quantity: line.quantity,
      stockNow,
      stockAfter: stockNow - line.quantity
    };
  });

  // What each account would be given back: the original entries' credits less their debits, per account (and per person
  // for a supplier's bill). Money accounts show as money; the opening-balance account as opening stock.
  const byAccount = new Map();
  for (const entry of entries) {
    for (const line of entry.lines) {
      const key = `${line.account}|${line.party ?? ''}`;
      const row = byAccount.get(key) ?? { account: line.account, party: line.party, paisa: 0 };
      row.paisa += (line.creditPaisa || 0) - (line.debitPaisa || 0);
      byAccount.set(key, row);
    }
  }
  const accounts = new Map(
    (await Account.find({ _id: { $in: [...byAccount.values()].map(r => r.account) } })).map(a => [
      String(a._id),
      a
    ])
  );
  const parties = new Map(
    (
      await Party.find({
        _id: { $in: [...byAccount.values()].map(r => r.party).filter(Boolean) }
      }).select('name')
    ).map(p => [String(p._id), p])
  );
  const money = [];
  for (const row of byAccount.values()) {
    if (row.paisa <= 0) continue;
    const account = accounts.get(String(row.account));
    if (!account) continue;
    if (row.party) {
      money.push({
        kind: 'supplier',
        name: parties.get(String(row.party))?.name ?? 'A supplier',
        paisa: row.paisa
      });
    } else if (account.moneyKind) {
      money.push({ kind: 'money', name: account.name, paisa: row.paisa });
    } else if (account.code === '3200') {
      money.push({ kind: 'opening', name: 'Opening stock', paisa: row.paisa });
    }
  }

  const materialRows = batch.lines.flatMap(l => l.costLines.filter(c => c.material));
  const names = new Map(
    (
      await Material.find({ _id: { $in: materialRows.map(c => c.material) } }).select('name unit')
    ).map(m => [String(m._id), m])
  );
  const materials = materialRows.map(c => ({
    name: names.get(String(c.material))?.name ?? 'Material',
    unit: names.get(String(c.material))?.unit,
    qty: c.materialQty
  }));

  return { refusal: null, sizes, money, materials };
};

/** Take the batch back. `userId` comes from the token. Returns the saved batch. */
export const takeBackBatch = async (batch, { reason, userId }) => {
  const check = async options => {
    const product = await Product.findOne({ _id: batch.product, business: batch.business });
    const entries = await batchEntriesToReverse(batch);
    const refusal = await takeBackRefusal(batch, product, entries, options);
    if (refusal) throw new ErrorResponse(refusal, 400);
    return { product, entries };
  };
  await check();

  const now = new Date();
  const claimed = await ProductionBatch.findOneAndUpdate(
    {
      _id: batch._id,
      status: 'closed',
      $or: [
        { correctingAt: { $exists: false } },
        { correctingAt: null },
        { correctingAt: { $lt: new Date(now - CLAIM_STALE_MS) } }
      ]
    },
    { $set: { correctingAt: now } },
    { timestamps: false }
  ).select('_id');
  if (!claimed) {
    throw new ErrorResponse('This batch is being changed right now — try again in a moment', 409);
  }
  const release = () =>
    ProductionBatch.updateOne(
      { _id: batch._id },
      { $unset: { correctingAt: 1 } },
      { timestamps: false }
    );

  const created = [];
  const applied = [];
  const returned = [];
  let removedMoves = [];
  try {
    // Re-check inside the claim: another request may have finished between the first check and the claim.
    const fresh = await ProductionBatch.findById(batch._id);
    if (fresh.status !== 'closed')
      throw new ErrorResponse('This batch was already taken back', 400);
    // Our own claim is not "being changed by someone else".
    const { product, entries } = await check({ ignoreClaim: true });

    for (const entry of entries) {
      const mirror = await reverseEntry(entry._id, {
        userId,
        memo: `Taken back: batch — ${articleOf(product)} — ${reason}`
      });
      created.push(mirror._id);
    }

    for (const line of fresh.lines) {
      const lineCost = line.costLines.reduce((s, c) => s + (c.amountPaisa || 0), 0);
      const { before } = await batchDeps.changeVariant(product._id, line.variantId, variant => {
        if (variant.stock < line.quantity) {
          throw new ErrorResponse(goneRefusal(line, variant.stock), 400);
        }
        const remaining = variant.stock - line.quantity;
        const left = Math.max(0, toPaisa(variant.costPrice) * variant.stock - lineCost);
        return {
          qty: -line.quantity,
          costPrice: remaining > 0 ? fromPaisa(Math.round(left / remaining)) : 0
        };
      });
      applied.push({ line, before });
    }

    for (const line of fresh.lines) {
      for (const c of line.costLines) {
        if (!c.material) continue;
        await putBackMaterial(fresh.business, c.material, c.materialQty, c.amountPaisa);
        returned.push({ material: c.material, qty: c.materialQty, valuePaisa: c.amountPaisa });
      }
    }
    // What the batch used is undone by the batch: its "use" lines leave each material's history, as they do for an order.
    removedMoves = (await MaterialMove.find({ batch: fresh._id, kind: 'use' })).map(m =>
      m.toObject()
    );
    if (removedMoves.length) await MaterialMove.deleteMany({ batch: fresh._id, kind: 'use' });

    fresh.status = 'taken-back';
    fresh.takenBack = { by: userId, at: now, reason };
    fresh.updatedBy = userId;
    await fresh.save();
  } catch (err) {
    // Put things back as they were: the mirror entries go (nothing else has seen them), then the pieces and the material.
    if (removedMoves.length) await MaterialMove.insertMany(removedMoves);
    for (const r of returned) {
      await putBackMaterial(batch.business, r.material, -r.qty, -r.valuePaisa);
    }
    for (const { line, before } of applied) {
      // Only the quantity moves back; the cost returns to what it was.
      await batchDeps.changeVariant(batch.product, line.variantId, () => ({
        qty: line.quantity,
        costPrice: before.costPrice
      }));
    }
    if (created.length) await JournalEntry.deleteMany({ _id: { $in: created } });
    await release();
    throw err;
  }
  await release();
  return ProductionBatch.findById(batch._id);
};
