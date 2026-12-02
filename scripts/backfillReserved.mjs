/*
 * Round 20: open orders now HOLD their pieces and the shelf drops at dispatch. Orders taken before that were already
 * taken off "free to sell" but hold nothing, so "on the shelf" reads too low by their pieces. This counts them in.
 *
 *   npm run backfill:reserved             dry run — changes nothing, prints each size: on the shelf now → after
 *   npm run backfill:reserved -- --apply  writes it
 *
 * Take a backup first (sudo bledger-backup) and run it right after the backend deploys. Safe to run twice: the second run
 * finds nothing. Delete this script (and utils/backfillReserved.js) in the next PR, like the other one-offs.
 */
import mongoose from 'mongoose';
import { backfillReserved } from '../utils/backfillReserved.js';

const APPLY = process.argv.includes('--apply');

await mongoose.connect(process.env.MONGODB_URI);
let exitCode = 0;
try {
  const report = await backfillReserved({ apply: APPLY });
  for (const s of report.sizes) {
    console.log(
      `${s.name} (${s.label}): on the shelf ${s.before} → ${s.after}  (on orders ${s.current} → ${s.target})`
    );
  }
  console.log(
    `${APPLY ? 'Done' : 'Dry run'}: ${report.openOrders} open orders, ${report.ordersToFlag} to mark as holding their pieces, ` +
      `${report.sizes.length} sizes to change.`
  );
  if (APPLY && report.stillOff) {
    console.log(
      `${report.stillOff} sizes are still off (an order was taken while this ran) — run it again.`
    );
  }
  if (!APPLY && (report.sizes.length > 0 || report.ordersToFlag > 0)) {
    console.log('Nothing was changed. Run again with --apply to write it.');
  }
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await mongoose.disconnect();
}
process.exit(exitCode);
