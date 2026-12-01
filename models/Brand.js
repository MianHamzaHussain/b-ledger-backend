import mongoose from 'mongoose';

/**
 * A brand a business sells — "Qam Style", "Glow". Master data per business (never shared across businesses), linked to
 * an article by id; an order line also keeps the brand's NAME as it was (a snapshot, like `productName`), so a rename
 * never rewrites history. Hidden (`isActive: false`), never deleted: old orders keep showing it.
 *
 * `nameKey` is the name as a person reads it (case, spacing and look-alike dashes ignored), so "Qam Style",
 * " qam  style " and "QAM-STYLE" cannot become three brands. The unique index on it is what makes two people creating
 * the same brand at once safe.
 */
const BrandSchema = new mongoose.Schema(
  {
    business: {
      type: mongoose.Schema.ObjectId,
      ref: 'Business',
      required: [true, 'Please select a business']
    },
    name: {
      type: String,
      required: [true, 'Please add a brand name'],
      trim: true,
      minlength: [1, 'Please add a brand name'],
      maxlength: [60, 'A brand name can not be more than 60 characters']
    },
    nameKey: { type: String, required: true },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.ObjectId, ref: 'User', required: true },
    updatedBy: { type: mongoose.Schema.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);

BrandSchema.index({ business: 1, nameKey: 1 }, { unique: true });
BrandSchema.index({ business: 1, isActive: 1, name: 1 });

export default mongoose.model('Brand', BrandSchema);
