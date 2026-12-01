import mongoose from 'mongoose';
import Brand from '../models/Brand.js';
import ErrorResponse from './errorResponse.js';
import { plainName } from './plainName.js';

/**
 * The key two spellings of one brand share: `plainName` (case, spacing, look-alike dashes) and ALSO a hyphen or underscore
 * read as a space, so "Qam Style", "qam-style" and "QAM_STYLE" are one brand. Not used for matching Shopify products,
 * where a hyphen can matter.
 */
export const brandKey = name => plainName(name).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();

/** A business may have this many brands — a guard against a runaway loop of "add", not a real limit. */
export const MAX_BRANDS = 200;

export const NOT_THIS_BUSINESS = 'Choose a brand from this business';

/**
 * Find the brand with this name in this business, or make it. "Create or get": the same name in any spelling returns the
 * one that exists (a hidden one is shown again), so the order form's "Add as a new brand" can never make a duplicate.
 * Two people adding "Glow" at once: the unique index lets one create it and the other gets that one back.
 * Returns `{ brand, created }`.
 */
export const findOrCreateBrand = async (business, rawName, userId) => {
  const name = String(rawName ?? '').trim();
  const nameKey = brandKey(name);
  if (!nameKey) throw new ErrorResponse('Please add a brand name', 400);
  if (name.length > 60)
    throw new ErrorResponse('A brand name can not be more than 60 characters', 400);

  const existing = await Brand.findOne({ business, nameKey });
  if (existing) {
    if (!existing.isActive) {
      existing.isActive = true;
      existing.updatedBy = userId;
      await existing.save();
    }
    return { brand: existing, created: false };
  }

  if ((await Brand.countDocuments({ business })) >= MAX_BRANDS) {
    throw new ErrorResponse(`A business can have up to ${MAX_BRANDS} brands`, 400);
  }
  try {
    const brand = await Brand.create({ business, name, nameKey, createdBy: userId });
    return { brand, created: true };
  } catch (err) {
    if (err?.code !== 11000) throw err;
    // Lost the race: the other request made it a moment ago — hand back theirs.
    return { brand: await Brand.findOne({ business, nameKey }), created: false };
  }
};

/**
 * The brand an article or order line points at must be one of THIS business's. `allowHidden` is for an order line that
 * already carries a brand which has since been hidden — it can stay; a hidden brand can not be newly chosen.
 */
export const assertBrandOf = async (business, brandId, { allowHidden = false } = {}) => {
  if (brandId === null || brandId === undefined) return null;
  if (!mongoose.isValidObjectId(brandId)) throw new ErrorResponse(NOT_THIS_BUSINESS, 400);
  const brand = await Brand.findOne({ _id: brandId, business }).select('name isActive');
  if (!brand || (!brand.isActive && !allowHidden)) {
    throw new ErrorResponse(NOT_THIS_BUSINESS, 400);
  }
  return brand;
};
