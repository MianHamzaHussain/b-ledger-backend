/*
 * Batches made before batch numbers existed get one, per business, oldest first.
 *
 *   npm run number:batches             dry run — changes nothing, prints each business: how many, from → to
 *   npm run number:batches -- --apply  writes it
 *
 * Take a backup first (sudo bledger-backup) and run it once after the backend deploys. Safe to run twice: the second
 * run finds nothing. Delete this script (and utils/numberBatches.js) in the next PR, like the other one-offs.
 */
import mongoose from 'mongoose';
import { numberBatches } from '../utils/numberBatches.js';

const APPLY = process.argv.includes('--apply');

await mongoose.connect(process.env.MONGODB_URI);
let exitCode = 0;
try {
  const report = await numberBatches({ apply: APPLY });
  for (const b of report.businesses) {
    console.log(`${b.name}: ${b.count} batches → #${b.from} to #${b.to}`);
  }
  if (report.businesses.length === 0) console.log('Every batch already has a number.');
  else if (APPLY) console.log('Done.');
  else console.log('Dry run. Nothing was changed. Run again with --apply to write it.');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await mongoose.disconnect();
}
process.exit(exitCode);
