import { z } from 'zod';

/** Clear one business's records — the typed name must match the business exactly. */
export const resetSchema = z.object({
  business: z.string().min(1, 'Choose a business'),
  confirmName: z.string().min(1, 'Type the business name to confirm')
});

/** Clear one business's hand-entered money — the typed name must match the business exactly. */
export const ledgerClearSchema = z.object({
  business: z.string().min(1, 'Choose a business'),
  confirmName: z.string().min(1, 'Type the business name to confirm')
});

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Not a valid id');

/** Who opened customers' personal data — filters for the Admin's access log. Dates are instants (the screen sends day bounds). */
export const accessLogQuerySchema = z.object({
  business: objectId.optional(),
  user: objectId.optional(),
  ref: objectId.optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50)
});
