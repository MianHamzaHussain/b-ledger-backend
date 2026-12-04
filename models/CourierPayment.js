import mongoose from 'mongoose';

/**
 * One journal entry made from TCS's own payment figures (utils/tcsPayouts.js), and what each parcel was before it — enough to
 * put every parcel back exactly if the entry is reversed in Books.
 */
const CourierPaymentSchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.ObjectId, ref: 'Business', required: true },
    courier: { type: mongoose.Schema.ObjectId, ref: 'Party', required: true },
    entry: { type: mongoose.Schema.ObjectId, ref: 'JournalEntry', required: true },
    /** The day TCS says it paid (absent for a charge billed but not yet paid). */
    paymentDate: { type: Date },
    parcels: [
      {
        _id: false,
        order: { type: mongoose.Schema.ObjectId, ref: 'Order', required: true },
        part: { type: String, enum: ['cod', 'charge'], required: true },
        previous: { type: mongoose.Schema.Types.Mixed }
      }
    ]
  },
  { timestamps: true }
);

CourierPaymentSchema.index({ entry: 1 }, { unique: true });

export default mongoose.model('CourierPayment', CourierPaymentSchema);
