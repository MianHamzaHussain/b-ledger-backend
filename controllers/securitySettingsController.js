import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import RefreshToken from '../models/RefreshToken.js';
import Session from '../models/Session.js';
import User from '../models/User.js';
import logger from '../utils/logger.js';
import { clearSettingsCache, getSecurity, setRequireTwoStep } from '../utils/appSettings.js';
import { keyIsReady } from '../utils/secretBox.js';
import { KEY } from '../utils/twoStep.js';

const view = async () => {
  clearSettingsCache();
  const security = await getSecurity();
  const changedBy = security.changedBy
    ? await User.findById(security.changedBy).select('name').lean()
    : null;
  return {
    requireTwoStep: security.requireTwoStep,
    changedAt: security.changedAt ?? null,
    changedBy: changedBy?.name ?? null,
    usersWithout: await User.countDocuments({ status: 'active', 'twoStep.enabledAt': null }),
    devicesWithout: await Session.countDocuments({ twoStepAt: null }),
    keyReady: keyIsReady(KEY)
  };
};

/** @route GET /api/v1/system/settings/security  (settings:read) */
export const getSecuritySettings = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await view() });
});

/** @route PUT /api/v1/system/settings/security  (settings:update) */
export const updateSecuritySettings = asyncHandler(async (req, res) => {
  const { requireTwoStep } = req.body;
  let signedOut = 0;

  if (requireTwoStep) {
    if (!keyIsReady(KEY)) {
      throw new ErrorResponse('The server is not ready for two-step sign-in yet', 400);
    }
    const session = await Session.findById(req.sid).select('twoStepAt').lean();
    if (!req.user.twoStep?.enabledAt || !session?.twoStepAt) {
      throw new ErrorResponse(
        'Set up two-step sign-in for yourself first, and sign in with it.',
        400
      );
    }
  }

  await setRequireTwoStep(requireTwoStep, req.user._id);
  if (requireTwoStep) {
    const doomed = await Session.find({ twoStepAt: null }).select('_id').lean();
    const ids = doomed.map(s => s._id);
    await Session.deleteMany({ _id: { $in: ids } });
    await RefreshToken.deleteMany({ session: { $in: ids } });
    signedOut = ids.length;
  }
  logger.info({ by: String(req.user._id), requireTwoStep, signedOut }, 'security setting changed');
  res.status(200).json({ success: true, data: { ...(await view()), signedOut } });
});
