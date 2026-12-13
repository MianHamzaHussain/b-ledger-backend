import { z } from 'zod';
import { PAGE_SIZE, MAX_PAGE_SIZE } from '../utils/pageSize.js';

const id = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Choose a business');
const name = z
  .string()
  .trim()
  .min(1, 'Please add a brand name')
  .max(60, 'A brand name can not be more than 60 characters');

/** Create-or-get: the same name in any spelling returns the brand that exists. */
export const brandCreateSchema = z.object({ business: id, name });

/** Rename and/or hide / show again. */
export const brandUpdateSchema = z
  .object({ name: name.optional(), isActive: z.boolean().optional() })
  .refine(v => v.name !== undefined || v.isActive !== undefined, 'Nothing to change');

/** The picker's search: names only, five at a time. */
export const brandLookupQuerySchema = z.object({
  business: id,
  search: z.string().trim().max(60).default(''),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(20).default(5),
  includeHidden: z.enum(['true', 'false']).default('false')
});

/** The Brands page: every brand of one business with how many articles use it. */
export const brandListQuerySchema = z.object({
  business: id,
  search: z.string().trim().max(60).default(''),
  status: z.enum(['active', 'hidden']).default('active'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE)
});
