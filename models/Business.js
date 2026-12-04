import mongoose from 'mongoose';
import { LOGO_MAX_CHARS } from '../utils/constants.js';

/** Shared URL validator. Empty is allowed; a present value must be a real URL. */
const optionalUrl = (label, hostPattern) => ({
  validator(value) {
    if (!value) return true;
    let url;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return hostPattern ? hostPattern.test(url.hostname) : true;
  },
  message: `Please provide a valid ${label}`
});

/**
 * A business is one brand/storefront — its own store link plus the social and
 * WhatsApp channels orders arrive through.
 *
 * It is also the scoping anchor for the whole permission system: users are
 * assigned to businesses, and `scope: 'own'` resolves to "rows belonging to
 * the businesses I am assigned to". Order, payment and expense models will all
 * carry a `business` ref for exactly this reason.
 */
const BusinessSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Please add a business name'],
      unique: true,
      trim: true,
      maxlength: [100, 'Name can not be more than 100 characters']
    },
    /**
     * What this business sells. The FIRST is the default: a new article with no category chosen goes there
     * (a delivery's new article, a customised piece put into stock, an older app version). Each article is in
     * exactly one of these, and its size menu is that category's.
     */
    categories: {
      type: [{ type: mongoose.Schema.ObjectId, ref: 'Category' }],
      default: undefined, // a legacy document without the field stays distinguishable from an empty list
      validate: [
        {
          validator: list => Array.isArray(list) && list.length >= 1,
          message: 'Please select at least one category'
        },
        {
          validator: list => !list || list.length <= 20,
          message: 'A business can have at most 20 categories'
        }
      ]
    },
    /**
     * DEPRECATED (round 15): a mirror of `categories[0]` for app versions from before a business could have
     * several. Kept in step by the validate hook below; never set it in new code. Removed in the contract round.
     */
    category: { type: mongoose.Schema.ObjectId, ref: 'Category' },
    /**
     * The brand's logo as a small `data:` image kept right on the business (the
     * browser resizes it first), so there is no file storage to run or back up apart
     * from the database. Validated in `schemas/businesses.js`; the length cap here is
     * the same ceiling as a second line of defence.
     */
    logo: { type: String, maxlength: [LOGO_MAX_CHARS, 'The logo is too large'] },
    /** The accent colour while this business is active, as #rrggbb. */
    brandColor: { type: String, match: [/^#[0-9a-fA-F]{6}$/, 'Use a colour like #1a73e8'] },
    /**
     * Print the brand in the parcel's contents on the courier slip ("Qam Style: Kurta (M) x2"). On unless turned off —
     * TCS has room for only about 50 characters, so a business may prefer the plain text.
     */
    brandOnSlip: { type: Boolean, default: true },
    /**
     * Does this business make one size from another (Unstitched → M)? Absent = work it out from its categories
     * (`stitchesSizesOf`): true when one has an "Unstitched"-like size. Only a stitching business is offered the
     * production batch's "Stitch from another size".
     */
    stitchesSizes: { type: Boolean },
    /** What a new article starts with for "keep selling when out of stock". */
    defaultAllowOversell: { type: Boolean, default: false },
    /**
     * This business's own one-tap requests for the courier slip ("Open parcel allowed") — shown as chips
     * beside the built-in ones. Edited by anyone who can change orders, through /orders/phrases, so nobody
     * needs the Businesses permission for a line of text.
     */
    requestPhrases: {
      type: [{ type: String, trim: true, maxlength: 60 }],
      default: [],
      validate: [list => list.length <= 12, 'Keep it to 12 requests']
    },
    /** Real data: the testing reset refuses this business until an admin turns this off. */
    isProtected: { type: Boolean, default: false },
    storeLink: {
      type: String,
      trim: true,
      validate: optionalUrl('store link')
    },
    facebookLink: {
      type: String,
      trim: true,
      validate: optionalUrl('Facebook link', /(^|\.)(facebook\.com|fb\.com|fb\.me)$/i)
    },
    instagramLink: {
      type: String,
      trim: true,
      validate: optionalUrl('Instagram link', /(^|\.)instagram\.com$/i)
    },
    whatsappNumber: {
      type: String,
      trim: true,
      // E.164-ish. Deliberately permissive on formatting, strict on shape.
      match: [/^\+?[0-9\s-]{7,20}$/, 'Please provide a valid WhatsApp number']
    },
    /**
     * FBR taxes the courier withholds from COD before remitting. Whether the WHT
     * is a reclaimable asset or a plain cost depends on `registered`, so this
     * lives per business — the ledger then calculates each business correctly.
     */
    codTax: {
      registered: { type: Boolean, default: false },
      whtPercent: {
        type: Number,
        default: 2,
        min: [0, 'Withholding rate can not be negative'],
        max: [100, 'Withholding rate can not exceed 100']
      },
      salesTaxPercent: {
        type: Number,
        default: 2,
        min: [0, 'Sales tax rate can not be negative'],
        max: [100, 'Sales tax rate can not exceed 100']
      }
    },
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active'
    },
    createdBy: { type: mongoose.Schema.ObjectId, ref: 'User', required: true },
    updatedBy: { type: mongoose.Schema.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);

/** Matches the common list query: active businesses, sorted by name. */
BusinessSchema.index({ status: 1, name: 1 });
BusinessSchema.index({ category: 1 }); // TODO(contract round): drop with the legacy field
BusinessSchema.index({ categories: 1 });

/**
 * The only place `categories` and the legacy `category` are reconciled. An older app that changes just
 * `category` moves it to the front; a legacy document or create fills `categories` from it; duplicates go.
 */
BusinessSchema.pre('validate', function () {
  const legacyOnly = this.isModified('category') && !this.isModified('categories');
  let list = (this.categories ?? []).map(String);
  if (legacyOnly && this.category) {
    list = [String(this.category), ...list.filter(id => id !== String(this.category))];
  } else if (list.length === 0 && this.category) {
    list = [String(this.category)];
  }
  this.categories = [...new Set(list)];
  this.category = this.categories[0];
});

export default mongoose.model('Business', BusinessSchema);
