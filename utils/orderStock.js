import {
  holdStock,
  unholdStock,
  releaseStock,
  shipHeldStock,
  reholdShipped,
  reserveStock
} from './stock.js';

/**
 * What each step in an order's life does to stock — in ONE place, decided by the order's `stockReserved` flag.
 *
 * Three numbers, in plain words: ON THE SHELF (`stock + reserved`) is what is physically there, ON ORDERS (`reserved`) is
 * what open orders have promised, FREE TO SELL (`stock`) is the difference. An open order HOLDS its pieces (free to sell
 * drops, the shelf does not); they leave the shelf at DISPATCH. See backend CLAUDE.md §10.16.
 *
 * `order.stockReserved` is true while the order's pieces sit in `reserved`. An open order taken BEFORE this rule has no
 * flag — its pieces were already taken off `stock` — so it must never take anything off `reserved`. Every helper here
 * changes the flag in memory; the caller's `order.save()` persists it.
 */

/** Plain `{ product, variantId, quantity }` lines — the shape the stock helpers take. */
export const stockLines = order =>
  order.items.map(i => ({ product: i.product, variantId: i.variantId, quantity: i.quantity }));

/** A new open order, or a cancelled one reopened: hold its pieces. Throws (and unwinds itself) if any line is short. */
export const holdForOrder = async (order, lines = stockLines(order)) => {
  await holdStock(lines, { allowOversell: true });
  order.stockReserved = true;
};

/**
 * The order is cancelled or returned: its pieces go back to free to sell. An open order that holds them just ends the
 * hold; an older one (no flag) or a dispatched one (already off the shelf) gives them back plainly.
 */
export const giveBackOrderStock = async order => {
  const lines = stockLines(order);
  if (order.stockReserved) await unholdStock(lines);
  else await releaseStock(lines);
  order.stockReserved = false;
};

/** DISPATCH: held pieces leave the shelf. An order without the flag has nothing held, so nothing moves. */
export const shipOrderStock = async order => {
  if (!order.stockReserved) return false;
  await shipHeldStock(stockLines(order));
  order.stockReserved = false;
  return true;
};

/** A dispatch that failed after the pieces were shipped: put them back on hold. */
export const undoShipOrderStock = async order => {
  await reholdShipped(stockLines(order));
  order.stockReserved = true;
};

/**
 * Edit an open order: its old lines go back, the new ones are taken, as one step that restores the old lines exactly if the
 * new ones can not be met (never a partial deduction, backend §5.3.2). The result is always a HELD order.
 */
export const swapOrderStock = async (order, oldLines, newLines) => {
  const wasHeld = order.stockReserved;
  if (wasHeld) await unholdStock(oldLines);
  else await releaseStock(oldLines);
  try {
    await holdStock(newLines, { allowOversell: true });
  } catch (err) {
    // Back to exactly how it was.
    if (wasHeld) await holdStock(oldLines, { allowOversell: true });
    else await reserveStock(oldLines, { allowOversell: true });
    throw err;
  }
  order.stockReserved = true;
};
