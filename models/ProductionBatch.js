import mongoose from 'mongoose';
import { getNextSequence } from '../utils/sequence.js';

/**
 * A production/receipt batch: one product, several of its variants stocked at
 * once. Each line carries its OWN quantity and unit cost, so variants are
 * costed independently. A batch is built as a **draft** (`open`), then **closed**
 * — which posts to inventory and, per variant, adds the quantity to stock and
 * re-averages the variant's cost (see productionController). Amounts on the wire
 * are rupees; unit cost is stored as integer paisa to match the ledger.
 */
/**
 * One itemised cost that went into a variant's batch — "Cloth", "Tailor",
 * "Packing". Kept as a breakdown (not a single number) so you can see WHAT a
 * variant's cost is made of. The lines sum to the variant's total cost.
 */
const CostLineSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      required: [true, 'Add a cost label'],
      trim: true,
      maxlength: [60, 'Label can not be more than 60 characters']
    },
    // A material line may be worth 0 (stock bought for nothing); the controller
    // requires every other cost to be above zero.
    amountPaisa: { type: Number, required: true, min: [0, 'Amount can not be negative'] },
    /**
     * Taken from the raw-material store rather than paid: `materialQty` of
     * `material`. Its amount is an estimate at the average while the batch is a
     * draft, and fixed at the average when the batch closes and the stock is taken.
     */
    material: { type: mongoose.Schema.ObjectId, ref: 'Material' },
    /** Stock the business already had when it started — booked to Opening balances. */
    opening: { type: Boolean },
    /**
     * Stitching: the pieces this line makes came out of another size of the same
     * product. The line's cost is the source's average cost (set when the batch
     * closes) and posts nothing — stock moved from one size to another.
     */
    fromStock: { type: Boolean },
    materialQty: { type: Number, min: [0, 'Quantity can not be negative'] },
    /**
     * How THIS cost is funded — so cloth can be owed to one supplier while packing
     * is paid cash. `onCredit` grows the `party`'s payable (shows on their
     * statement); otherwise it is paid from cash/bank at close.
     */
    method: { type: String, enum: ['cash', 'bank'], default: 'cash' },
    onCredit: { type: Boolean, default: false },
    party: { type: mongoose.Schema.ObjectId, ref: 'Party' },
    /**
     * Paid from a chosen money account (or by a partner personally) rather than
     * the original cash/bank: `moneyRef` is what the owner picked (`money:<id>`
     * or `partner:<id>`, kept so the form shows it again), `moneyAccount` the
     * ledger account it resolved to.
     */
    moneyRef: { type: String },
    moneyAccount: { type: mongoose.Schema.ObjectId, ref: 'Account' }
  },
  { _id: true }
);

const BatchLineSchema = new mongoose.Schema(
  {
    /** Which variant (an embedded Product.variants id) this line stocks. */
    variantId: { type: mongoose.Schema.ObjectId, required: [true, 'Please select a variant'] },
    variantLabel: { type: String, default: 'Default' },
    quantity: {
      type: Number,
      required: [true, 'Please add a quantity'],
      min: [1, 'Quantity must be at least 1']
    },
    /**
     * The itemised costs for this variant's run. They sum to the variant's total
     * cost; ÷ quantity gives the unit cost that is moving-averaged into the
     * product's variant on close.
     */
    costLines: {
      type: [CostLineSchema],
      validate: {
        validator: v => Array.isArray(v) && v.length > 0,
        message: 'Add at least one cost for each variant'
      }
    },
    /**
     * The sale price to set on the variant when the batch closes (rupees). Seeded
     * from the variant's current price in the form; the user can adjust it in the
     * close review before it commits.
     */
    salePrice: { type: Number, min: [0, 'Price can not be negative'] }
  },
  { _id: true }
);

/** Total cost of a variant line (paisa) = Σ its cost lines. */
BatchLineSchema.virtual('totalCostPaisa').get(function () {
  return (this.costLines || []).reduce((sum, c) => sum + (c.amountPaisa || 0), 0);
});
/** Unit cost (paisa) = total ÷ quantity, rounded. */
BatchLineSchema.virtual('unitCostPaisa').get(function () {
  const total = (this.costLines || []).reduce((sum, c) => sum + (c.amountPaisa || 0), 0);
  return this.quantity > 0 ? Math.round(total / this.quantity) : 0;
});
BatchLineSchema.set('toJSON', { virtuals: true });
BatchLineSchema.set('toObject', { virtuals: true });

/** One correction of a closed batch: when, by whom, why, what moved per size and which entries it posted. */
const CorrectionSchema = new mongoose.Schema(
  {
    at: { type: Date, required: true },
    by: { type: mongoose.Schema.ObjectId, ref: 'User' },
    reason: { type: String, maxlength: 300 },
    lines: [
      new mongoose.Schema(
        {
          variantLabel: String,
          qtyFrom: Number,
          qtyTo: Number,
          costFromPaisa: Number,
          costToPaisa: Number,
          saleFrom: Number,
          saleTo: Number,
          /** Pieces this size is short after the correction (a size that may be sold when out of stock). */
          shortAfter: Number
        },
        { _id: false }
      )
    ],
    entries: [{ type: mongoose.Schema.ObjectId, ref: 'JournalEntry' }]
  },
  { _id: true }
);

const ProductionBatchSchema = new mongoose.Schema(
  {
    business: {
      type: mongoose.Schema.ObjectId,
      ref: 'Business',
      required: [true, 'Please select a business']
    },
    product: {
      type: mongoose.Schema.ObjectId,
      ref: 'Product',
      required: [true, 'Please select a product']
    },

    lines: {
      type: [BatchLineSchema],
      validate: {
        validator: v => Array.isArray(v) && v.length > 0,
        message: 'Add at least one variant to produce'
      }
    },

    /**
     * Stitching: closing takes every line's quantity out of this size of the same
     * product (e.g. Unstitched) instead of adding new stock.
     */
    sourceVariantId: { type: mongoose.Schema.ObjectId },
    sourceVariantLabel: { type: String },

    /** Per business, given at create, never changed (Batch #0012). Old batches get one from `npm run number:batches`. */
    batchNumber: { type: String, trim: true },

    status: { type: String, enum: ['open', 'closed', 'taken-back'], default: 'open' },

    // ── Denormalised for the lean list (kept in step in pre-save) ──────────
    /** Total units across all lines. */
    totalQuantity: { type: Number, default: 0 },
    /** Total cost across all lines (paisa) = Σ quantity × unitCost. */
    totalCostPaisa: { type: Number, default: 0 },

    closeEntry: { type: mongoose.Schema.ObjectId, ref: 'JournalEntry' },
    closedAt: { type: Date },

    /** Held while a correction or a take-back runs, so two taps cannot both act. Stale after 10 minutes. */
    correctingAt: { type: Date },
    /** Set when a closed batch is taken back (entered by mistake): the record stays, who did it and why. */
    takenBack: {
      type: new mongoose.Schema(
        {
          by: { type: mongoose.Schema.ObjectId, ref: 'User' },
          at: { type: Date },
          reason: { type: String, maxlength: 300 }
        },
        { _id: false }
      )
    },
    /** What each correction of this closed batch changed — never edited in place, the history keeps what it was. */
    corrections: { type: [CorrectionSchema], default: [] },

    createdBy: { type: mongoose.Schema.ObjectId, ref: 'User', required: true },
    updatedBy: { type: mongoose.Schema.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);

ProductionBatchSchema.index({ business: 1, status: 1 });
ProductionBatchSchema.index({ business: 1, product: 1 });
ProductionBatchSchema.index({ business: 1, createdAt: -1 });
// Partial, not sparse: a batch made before numbers existed has none (backend CLAUDE §10.8, `clientRef`).
ProductionBatchSchema.index(
  { business: 1, batchNumber: 1 },
  { unique: true, partialFilterExpression: { batchNumber: { $type: 'string' } } }
);

/** The number comes from an atomic sequence per business — never "count + 1", which two new batches could share. */
ProductionBatchSchema.pre('save', async function () {
  if (this.isNew && !this.batchNumber) {
    const seq = await getNextSequence(`batch:${this.business}`);
    this.batchNumber = String(seq).padStart(4, '0');
  }
});

/** Keep the denormalised totals in step with the lines (cost = Σ cost lines). */
ProductionBatchSchema.pre('save', function () {
  this.totalQuantity = (this.lines || []).reduce((sum, l) => sum + (l.quantity || 0), 0);
  this.totalCostPaisa = (this.lines || []).reduce(
    (sum, l) => sum + (l.costLines || []).reduce((s, c) => s + (c.amountPaisa || 0), 0),
    0
  );
});

export default mongoose.model('ProductionBatch', ProductionBatchSchema);
