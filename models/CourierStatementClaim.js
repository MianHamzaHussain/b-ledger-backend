import mongoose from 'mongoose';

/**
 * One TCS account is shared by several businesses, and one statement covers all of them. The statement's OWN charges (its
 * notification charge, TCS's rounding) belong to no parcel, so exactly one business may book them: whoever ticks it first
 * holds this claim, unique per (provider, account, invoice). Undoing that business's entry frees it.
 */
const CourierStatementClaimSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, enum: ['tcs'] },
    /** A hash of the account number (utils/couriers/tcsAccount.js), never the number itself. */
    accountKey: { type: String, required: true },
    invoiceNumber: { type: String, required: true },
    business: { type: mongoose.Schema.ObjectId, ref: 'Business', required: true },
    entry: { type: mongoose.Schema.ObjectId, ref: 'JournalEntry' }
  },
  { timestamps: true }
);

CourierStatementClaimSchema.index(
  { provider: 1, accountKey: 1, invoiceNumber: 1 },
  { unique: true }
);
CourierStatementClaimSchema.index({ entry: 1 }, { sparse: true });

export default mongoose.model('CourierStatementClaim', CourierStatementClaimSchema);
