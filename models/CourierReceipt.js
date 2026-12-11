import mongoose from 'mongoose';

/**
 * A PostEx Cash Payment Receipt (CPR) added to a courier's wallet. PostEx releases one per payout; it is the only
 * record of what PostEx actually paid and charged, parcel by parcel, so it — not a calculation — fills the wallet.
 * One document per (business, courier, CPR number): adding the same receipt again only finishes the rows still waiting.
 * Only the figures are kept, never the PDF and never a customer's details.
 */
const RowSchema = new mongoose.Schema(
  {
    tracking: { type: String, required: true },
    status: {
      type: String,
      enum: ['delivered', 'returned', 'in-process', 'return-to-origin', 'return-to-shipper'],
      required: true
    },
    /** A TCS statement row is split into parts, each settled once: `cod` or `charge` (PostEx rows have none). */
    part: { type: String, enum: ['cod', 'charge'] },
    /** TCS: what it took for the parcel's own charge, the withholdings it kept, and the extra non-filer tax (paisa). */
    chargePaisa: { type: Number },
    whPaisa: { type: Number },
    extraWhPaisa: { type: Number },
    codPaisa: { type: Number, required: true },
    shippingPaisa: { type: Number, default: 0 },
    gstPaisa: { type: Number, default: 0 },
    deductionPaisa: { type: Number, default: 0 },
    /** The new PostEx layout's two 2 % columns (their sum is deductionPaisa); absent on older receipts. */
    whIncomeTaxPaisa: Number,
    whSalesTaxPaisa: Number,
    /** What PostEx paid (+) or took (−) for this parcel. */
    netPaisa: { type: Number, required: true },
    order: { type: mongoose.Schema.ObjectId, ref: 'Order' },
    /**
     * applied: on the wallet · pending: waiting for a person · ignored: not a parcel of this business in B Ledger ·
     * elsewhere: a courier invoice already recorded it (nothing is posted for it here)
     */
    outcome: {
      type: String,
      enum: ['applied', 'pending', 'ignored', 'elsewhere'],
      required: true
    },
    /** How the parcel was settled: paid, topup, charge, moveCharge, chargeDiff (see utils/courierReceipts.js). */
    case: { type: String },
    reason: { type: String },
    /** The journal entry that put this parcel on the wallet. */
    entry: { type: mongoose.Schema.ObjectId, ref: 'JournalEntry' },
    /** What the parcel held before this receipt touched it, so undoing the entry can put it back exactly. */
    previous: { type: mongoose.Schema.Types.Mixed }
  },
  { _id: false }
);

const CourierReceiptSchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.ObjectId, ref: 'Business', required: true },
    courier: { type: mongoose.Schema.ObjectId, ref: 'Party', required: true },
    /** Whose paper this is. Absent = PostEx. For TCS `cprNumber` is the statement's invoice number. */
    provider: { type: String, enum: ['postex', 'tcs'] },
    cprNumber: { type: String, required: true },
    cprDate: { type: Date, required: true },
    merchant: { type: String },
    totals: {
      netPaisa: Number,
      codPaisa: Number,
      shippingPaisa: Number,
      gstPaisa: Number,
      deductionPaisa: Number,
      /** PostEx: lines it took off the payout that are not parcels (a person says what each is). */
      miscellaneousPaisa: Number,
      delivered: Number,
      returned: Number,
      /** TCS: withheld tax, the extra non-filer tax, the statement's own charges (paisa). */
      whPaisa: Number,
      extraWhPaisa: Number,
      statementChargesPaisa: Number
    },
    /** TCS: the choice made for the extra non-filer tax when this statement was added (owed · advance · cost). */
    taxChoice: { type: String },
    /** TCS: this business took the statement's own charges (notification, rounding) on this journal entry. */
    statementChargesEntry: { type: mongoose.Schema.ObjectId, ref: 'JournalEntry' },
    rows: { type: [RowSchema], default: [] },
    /**
     * PostEx's Miscellaneous lines (not parcels). What each is was chosen by a person when the receipt was added:
     * `owed` (PostEx owes it back — it stays on the courier's account) or `cost` (a delivery cost). `entry` is the
     * journal entry that booked it, so adding the receipt again never posts it twice.
     */
    miscellaneous: {
      type: [
        new mongoose.Schema(
          {
            ref: { type: String, required: true },
            description: String,
            cn: String,
            amountPaisa: { type: Number, required: true },
            choice: { type: String, enum: ['owed', 'cost'] },
            entry: { type: mongoose.Schema.ObjectId, ref: 'JournalEntry' },
            order: { type: mongoose.Schema.ObjectId, ref: 'Order' }
          },
          { _id: false }
        )
      ],
      default: []
    },
    /** The journal entries made from this receipt (one per time it was added). */
    entries: { type: [mongoose.Schema.ObjectId], ref: 'JournalEntry', default: [] },
    /** Held while a receipt is being added, so two taps cannot add it twice. */
    applyingAt: { type: Date },
    importedBy: { type: mongoose.Schema.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);

CourierReceiptSchema.index({ business: 1, courier: 1, cprNumber: 1 }, { unique: true });
CourierReceiptSchema.index({ business: 1, courier: 1, cprDate: -1 });
CourierReceiptSchema.index({ entries: 1 }, { sparse: true });
// A refund or exchange looks up PostEx's own figures for a parcel, by order and by (reversal) tracking number.
CourierReceiptSchema.index({ business: 1, 'rows.order': 1 });
CourierReceiptSchema.index({ business: 1, 'rows.tracking': 1 });

export default mongoose.model('CourierReceipt', CourierReceiptSchema);
