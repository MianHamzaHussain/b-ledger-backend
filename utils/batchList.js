/** What the production batch list returns per row: lean, the per-size lines come from the detail endpoint. */
export const BATCH_LIST_SELECT =
  'product batchNumber totalQuantity totalCostPaisa status closedAt createdAt sourceVariantLabel';
export const BATCH_LIST_POPULATE = { path: 'product', select: 'name articleNumber' };
