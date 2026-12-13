import mongoose from 'mongoose';
import { twoStepRecovery } from '../utils/twoStepReset.js';

// Server only. `npm run two-step:reset -- --user <email|phone> [--switch-off] [--apply]`
const args = process.argv.slice(2);
const at = args.indexOf('--user');

await mongoose.connect(process.env.MONGODB_URI);
const lines = await twoStepRecovery({
  user: at >= 0 ? args[at + 1] : undefined,
  switchOff: args.includes('--switch-off'),
  apply: args.includes('--apply')
});
console.log(lines.join('\n'));
await mongoose.disconnect();
