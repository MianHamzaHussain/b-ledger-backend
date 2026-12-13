import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import SignInTicket from '../models/SignInTicket.js';
import Session from '../models/Session.js';
import User from '../models/User.js';
import { clearSettingsCache, getSecurity } from '../utils/appSettings.js';
import { completeSignIn } from './authController.js';
import {
  checkTotp,
  clearTwoStep,
  enrolment,
  findTicket,
  makeTicket,
  newBackupCodes,
  newSecret,
  open,
  seal,
  spendCode,
  TOO_LATE
} from '../utils/twoStep.js';

/** The person behind a ticket, refused like a normal sign-in would. */
const ticketUser = async row => {
  const user = await User.findById(row.user).select(
    '+mustChangePassword +tokenVersion +knownDevices'
  );
  if (!user || user.status === 'inactive') throw new ErrorResponse(TOO_LATE, 401);
  return user;
};

/** @route POST /api/v1/auth/two-step/verify  (public: the ticket is the proof of the password) */
export const verifyTwoStep = asyncHandler(async (req, res) => {
  const row = await findTicket(req.body.ticket, 'code');
  const user = await ticketUser(row);
  await spendCode(row, user._id, req.body.code);
  // One ticket, one sign-in.
  const taken = await SignInTicket.deleteOne({ _id: row._id });
  if (!taken.deletedCount) throw new ErrorResponse(TOO_LATE, 401);
  await completeSignIn(user, res, req, { twoStepAt: new Date() });
});

const startSetup = async (row, user) => {
  const secret = newSecret();
  await SignInTicket.updateOne({ _id: row._id }, { $set: { pendingSecret: seal(secret) } });
  return enrolment(secret, user.email || user.phone);
};

/** Check the first code against the pending secret, save it, and make the backup codes. */
const finishSetup = async (row, code) => {
  if (!row.pendingSecret) throw new ErrorResponse(TOO_LATE, 401);
  const step = await checkTotp(open(row.pendingSecret), String(code).replace(/\s/g, ''));
  if (step === null) {
    const after = await SignInTicket.findByIdAndUpdate(
      row._id,
      { $inc: { attempts: 1 } },
      { new: true }
    );
    if (after && after.attempts >= 5) await SignInTicket.deleteOne({ _id: row._id });
    throw new ErrorResponse('That code is not right', 401);
  }
  const taken = await SignInTicket.deleteOne({ _id: row._id });
  if (!taken.deletedCount) throw new ErrorResponse(TOO_LATE, 401);
  const codes = newBackupCodes();
  await User.updateOne(
    { _id: row.user },
    {
      $set: {
        twoStep: {
          secret: row.pendingSecret,
          enabledAt: new Date(),
          lastStep: step,
          backupCodes: codes.stored
        }
      }
    }
  );
  return codes.shown;
};

/** @route POST /api/v1/auth/two-step/setup  (public, setup ticket) */
export const setupTwoStep = asyncHandler(async (req, res) => {
  const row = await findTicket(req.body.ticket, 'setup');
  const user = await ticketUser(row);
  res.status(200).json({ success: true, data: await startSetup(row, user) });
});

/** @route POST /api/v1/auth/two-step/setup/finish  (public, setup ticket) */
export const finishTwoStepSetup = asyncHandler(async (req, res) => {
  const row = await findTicket(req.body.ticket, 'setup');
  const user = await ticketUser(row);
  const backupCodes = await finishSetup(row, req.body.code);
  await completeSignIn(user, res, req, { twoStepAt: new Date(), extra: { backupCodes } });
});

/** @route GET /api/v1/auth/two-step  (signed in) */
export const getTwoStep = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).select('+twoStep.backupCodes');
  res.status(200).json({
    success: true,
    data: {
      enabled: Boolean(user.twoStep?.enabledAt),
      enabledAt: user.twoStep?.enabledAt ?? null,
      backupCodesLeft: (user.twoStep?.backupCodes ?? []).filter(c => !c.usedAt).length,
      required: (await getSecurity()).requireTwoStep
    }
  });
});

/** @route POST /api/v1/auth/two-step/start  (signed in: set it up from the account menu) */
export const startOwnTwoStep = asyncHandler(async (req, res) => {
  if (req.user.twoStep?.enabledAt) {
    throw new ErrorResponse('Two-step sign-in is already on', 400);
  }
  const ticket = await makeTicket(req.user._id, 'setup', req);
  const row = await findTicket(ticket, 'setup');
  res.status(200).json({ success: true, data: { ticket, ...(await startSetup(row, req.user)) } });
});

/** @route POST /api/v1/auth/two-step/start/finish  (signed in) */
export const finishOwnTwoStep = asyncHandler(async (req, res) => {
  // A signed-in person: a wrong code is never a 401, which would end their session.
  const asBadRequest = err => {
    if (err.statusCode === 401) throw new ErrorResponse(err.message, 400);
    throw err;
  };
  const row = await findTicket(req.body.ticket, 'setup').catch(asBadRequest);
  if (String(row.user) !== String(req.user._id)) throw new ErrorResponse(TOO_LATE, 400);
  const backupCodes = await finishSetup(row, req.body.code).catch(asBadRequest);
  // This device has now passed the second step.
  await Session.updateOne({ _id: req.sid }, { $set: { twoStepAt: new Date() } });
  res.status(200).json({ success: true, data: { backupCodes } });
});

/** A current code from the person themselves (changing their own two-step). */
const requireOwnCode = async (req, code) => {
  const ticket = await makeTicket(req.user._id, 'code', req);
  const row = await findTicket(ticket, 'code');
  try {
    await spendCode(row, req.user._id, code);
  } catch (err) {
    // A wrong code is not a lost sign-in: never a 401, which would end the session.
    if (err.statusCode === 401) throw new ErrorResponse(err.message, 400);
    throw err;
  } finally {
    await SignInTicket.deleteOne({ _id: row._id });
  }
};

/** @route POST /api/v1/auth/two-step/backup-codes  (signed in, needs a current code) */
export const makeNewBackupCodes = asyncHandler(async (req, res) => {
  await requireOwnCode(req, req.body.code);
  const codes = newBackupCodes();
  await User.updateOne({ _id: req.user._id }, { $set: { 'twoStep.backupCodes': codes.stored } });
  res.status(200).json({ success: true, data: { backupCodes: codes.shown } });
});

/** @route DELETE /api/v1/auth/two-step  (signed in, password and code; refused while it is required) */
export const disableTwoStep = asyncHandler(async (req, res) => {
  clearSettingsCache();
  if ((await getSecurity()).requireTwoStep) {
    throw new ErrorResponse('Two-step sign-in is required for everyone', 400);
  }
  const user = await User.findById(req.user._id).select('+password');
  if (!(await user.matchPassword(req.body.password))) {
    throw new ErrorResponse('That password is not right', 400);
  }
  await requireOwnCode(req, req.body.code);
  await clearTwoStep(req.user._id);
  res.status(200).json({ success: true, data: {} });
});
