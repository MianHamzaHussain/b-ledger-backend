import User from '../models/User.js';
import { clearTwoStep } from './twoStep.js';
import { getSecurity, setRequireTwoStep } from './appSettings.js';
import RefreshToken from '../models/RefreshToken.js';
import Session from '../models/Session.js';

/**
 * Server-only recovery, for when nobody can sign in (a lost key, or the only Admin's lost phone). Dry unless
 * `apply`. Returns the lines to print.
 */
export const twoStepRecovery = async ({ user, switchOff = false, apply = false }) => {
  const lines = [];
  if (user) {
    const found = await User.findOne({ $or: [{ email: user.toLowerCase() }, { phone: user }] });
    if (!found) return [`No one with "${user}"`];
    lines.push(`${apply ? 'Reset' : 'Would reset'} two-step sign-in for ${found.name}`);
    if (apply) {
      await clearTwoStep(found._id);
      await Session.deleteMany({ user: found._id });
      await RefreshToken.deleteMany({ user: found._id });
    }
  }
  if (switchOff) {
    const { requireTwoStep } = await getSecurity();
    lines.push(
      `${apply ? 'Switched off' : 'Would switch off'} the two-step requirement (it is ${requireTwoStep ? 'on' : 'off'})`
    );
    if (apply) await setRequireTwoStep(false, undefined);
  }
  if (!lines.length) lines.push('Nothing to do: give --user <email|phone> and/or --switch-off');
  if (!apply) lines.push('Dry run. Add --apply to write.');
  return lines;
};
