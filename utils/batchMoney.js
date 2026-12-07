import { changeVariant } from './stock.js';

/**
 * The money rule for correcting a closed batch's quantity and cost (backend CLAUDE §10.2i).
 *
 * `Q0`/`C0` are the line's old quantity and total cost (paisa), `Q1`/`C1` the new ones, `free` the size's free-to-sell stock
 * before the change. Of the old Q0 pieces, `gone` are sold or held for orders (their cost was copied onto the order when it was
 * taken), so the cost difference on them is trued up in Cost of Goods Sold and only the rest moves the shelf's value:
 *
 *   gone          = Q0 − min(free, Q0)
 *   soldShare     = round(gone × (C1/Q1 − C0/Q0))          → Cost of Goods Sold
 *   inventoryMove = (C1 − C0) − soldShare                  → the size's stock value
 *
 * so `soldShare + inventoryMove = C1 − C0`, to the paisa, whatever the quantities.
 */
export const correctionMoney = ({ oldQty, oldCostPaisa, newQty, newCostPaisa, free }) => {
  const gone = oldQty - Math.min(Math.max(0, free), oldQty);
  const unitOld = oldCostPaisa / oldQty;
  const unitNew = newCostPaisa / newQty;
  const soldShare = Math.round(gone * (unitNew - unitOld));
  return { gone, soldShare, inventoryMove: newCostPaisa - oldCostPaisa - soldShare };
};

/**
 * Why a size that may not be sold when out of stock can not be lowered by this much. `stock` is free to sell (negative =
 * short); a shortage is said as one, never shown as 0.
 */
export const lowerRefusal = ({ article, size, stock, reserved }) =>
  stock >= 0
    ? `Only ${stock} ${article} ${size} are free to sell (${reserved} on orders) — you can lower it by at most ${stock}`
    : `${article} ${size} is already ${-stock} short (${reserved} on orders) — cancel or change those orders first, or turn on Keep selling when out of stock for this size`;

/** Tests replace `changeVariant` to make a stock write fail half-way. */
export const batchDeps = { changeVariant };
