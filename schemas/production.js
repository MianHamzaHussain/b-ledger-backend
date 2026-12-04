import { z } from 'zod';

/** Why a closed batch is being corrected — kept in its history. */
const reason = z
  .string({ error: 'Say why the batch is being corrected' })
  .trim()
  .min(3, 'Say why the batch is being corrected')
  .max(300, 'Keep the reason under 300 characters');

/** A correction of a closed batch: the lines (sizes, quantities, costs, sale prices) and the reason. */
export const batchCorrectionSchema = z.object({
  lines: z.array(z.object({}).loose()).min(1, 'Add at least one variant'),
  reason
});

/** Taking a closed batch back: the person's own words, kept on the batch. */
export const batchTakeBackSchema = z.object({
  reason
});
