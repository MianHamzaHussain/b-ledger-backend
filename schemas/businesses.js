import { z } from 'zod';
import { LOGO_MAX_CHARS } from '../utils/constants.js';

const id = z.string().min(1, 'Required');
const link = z.string().trim().optional();

/**
 * A logo is a small png/jpeg/webp `data:` image of at most 150 KB. Anything else — an
 * SVG (which can carry script), a remote URL, a different type — is refused, because
 * the app shows it on every screen for everyone assigned to the business. `null`
 * removes the logo.
 */
const logo = z
  .string()
  .max(LOGO_MAX_CHARS, 'The logo is too large — use one under 150 KB')
  .regex(
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
    'The logo must be a PNG, JPEG or WebP image'
  )
  .nullable()
  .optional();

const brandColor = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #1a73e8')
  .nullable()
  .optional();

const codTax = z
  .object({
    registered: z.boolean().optional(),
    whtPercent: z.coerce.number().min(0).max(100).optional(),
    salesTaxPercent: z.coerce.number().min(0).max(100).optional()
  })
  .optional();

const categories = z
  .array(id)
  .min(1, 'Please select at least one category')
  .max(20, 'A business can have at most 20 categories');

const businessFields = z.object({
  name: z.string().trim().min(1, 'Please add a business name'),
  // What it sells — the first is the default. `category` is the older single field, still accepted (deprecated).
  categories: categories.optional(),
  category: id.optional(),
  storeLink: link,
  facebookLink: link,
  instagramLink: link,
  whatsappNumber: z.string().trim().optional(),
  codTax,
  logo,
  brandColor,
  // New articles start with "keep selling when out of stock" on or off.
  defaultAllowOversell: z.boolean().optional(),
  // Print each line's brand in the courier slip's contents (on unless turned off).
  brandOnSlip: z.boolean().optional(),
  // Makes one size from another (Unstitched → M): true / false, or null to let the categories decide.
  stitchesSizes: z.boolean().nullable().optional(),
  // Admin-only (the route strips it for anyone else): shields real data from the testing reset.
  isProtected: z.boolean().optional(),
  status: z.enum(['active', 'inactive']).optional()
});

export const businessCreateSchema = businessFields.refine(b => b.categories || b.category, {
  message: 'Please select at least one category',
  path: ['categories']
});

// Update leaves every field optional — a PUT may touch just one.
export const businessUpdateSchema = businessFields.partial();

/** The business picker: typed text, five at a time. */
export const businessLookupQuerySchema = z.object({
  search: z.string().trim().max(60).default(''),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(20).default(5)
});
