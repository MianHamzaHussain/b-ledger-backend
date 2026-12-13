import crypto from 'node:crypto';
import { generateSecret, generateURI, verify } from 'otplib';
import QRCode from 'qrcode';

import SignInTicket from '../models/SignInTicket.js';
import User from '../models/User.js';
import ErrorResponse from './errorResponse.js';
import logger from './logger.js';
import sendEmail from './sendEmail.js';
import { decryptSecret, encryptSecret } from './secretBox.js';

export const KEY = 'TWO_STEP_SECRET_KEY';
export const ISSUER = 'B Ledger';

const CODE_TICKET_MS = 5 * 60_000;
const SETUP_TICKET_MS = 15 * 60_000;
const TICKET_ATTEMPTS = 5;
const LOCK_AFTER = 10;
const LOCK_MS = 15 * 60_000;
const BACKUP_COUNT = 10;
/** No look-alikes: no 0/O, 1/I/L. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const TOO_LATE = 'That sign-in took too long. Sign in again.';
const WRONG = 'That code is not right';

/** The mail door; tests replace it. */
export const twoStepDeps = { send: sendEmail };

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

export const seal = secret => encryptSecret(secret, KEY);
export const open = saved => decryptSecret(saved, KEY);

/** What the person's app scans, and the same key in groups of four for typing. */
export const enrolment = async (secret, label) => {
  const uri = generateURI({ secret, label, issuer: ISSUER });
  return { qr: await QRCode.toDataURL(uri), key: secret.match(/.{1,4}/g).join(' ') };
};
export const newSecret = () => generateSecret();

/** The accepted 30-second step, or null. One step either side covers a phone clock that is a little off. */
export const checkTotp = async (secret, code, afterTimeStep) => {
  const result = await verify({
    secret,
    token: code,
    epochTolerance: 30,
    ...(afterTimeStep ? { afterTimeStep } : {})
  });
  return result.valid ? result.timeStep : null;
};

const normalise = code => String(code).replace(/[\s-]/g, '').toUpperCase();

export const newBackupCodes = () => {
  const codes = Array.from({ length: BACKUP_COUNT }, () =>
    Array.from({ length: 10 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('')
  );
  return {
    shown: codes.map(c => `${c.slice(0, 5)}-${c.slice(5)}`),
    stored: codes.map(c => ({ hash: sha256(c) }))
  };
};

export const makeTicket = async (userId, purpose, req, extra = {}) => {
  const ticket = crypto.randomBytes(32).toString('base64url');
  await SignInTicket.create({
    user: userId,
    purpose,
    hash: sha256(ticket),
    ip: req?.ip,
    expiresAt: new Date(Date.now() + (purpose === 'code' ? CODE_TICKET_MS : SETUP_TICKET_MS)),
    ...extra
  });
  return ticket;
};

export const findTicket = async (ticket, purpose) => {
  const row = await SignInTicket.findOne({
    hash: sha256(String(ticket ?? '')),
    purpose,
    expiresAt: { $gt: new Date() }
  });
  if (!row) throw new ErrorResponse(TOO_LATE, 401);
  return row;
};

const lockedMessage = until =>
  `Too many wrong codes. Try again in ${Math.ceil((until - Date.now()) / 60_000)} minutes.`;

const alertLocked = async user => {
  try {
    await twoStepDeps.send({
      email: user.email,
      subject: 'Wrong sign-in codes on your B Ledger account',
      message:
        'Someone signed in with your password but not your code. If it was not you, change your password.'
    });
  } catch (err) {
    logger.error({ err: err.message }, 'two-step alert email failed');
  }
};

/** A wrong code: counts on the ticket and on the person, and locks them after ten in a row. */
const countWrong = async (row, userId) => {
  const ticket = await SignInTicket.findByIdAndUpdate(
    row._id,
    { $inc: { attempts: 1 } },
    { new: true }
  );
  if (ticket && ticket.attempts >= TICKET_ATTEMPTS) await SignInTicket.deleteOne({ _id: row._id });

  const user = await User.findByIdAndUpdate(
    userId,
    { $inc: { 'twoStep.failedCount': 1 } },
    { new: true }
  ).select('+twoStep.failedCount +twoStep.lockedUntil');
  if (user.twoStep.failedCount >= LOCK_AFTER) {
    await User.updateOne(
      { _id: userId },
      {
        $set: { 'twoStep.lockedUntil': new Date(Date.now() + LOCK_MS), 'twoStep.failedCount': 0 }
      }
    );
    await alertLocked(user);
  }
};

/**
 * Check a 6-digit or backup code for the person signing in. Each code works once, even in two requests at once.
 * Throws the answer for a wrong or locked attempt.
 */
export const spendCode = async (row, userId, code) => {
  const user = await User.findById(userId).select(
    '+twoStep.secret +twoStep.lastStep +twoStep.backupCodes +twoStep.lockedUntil'
  );
  const lockedUntil = user?.twoStep?.lockedUntil;
  if (lockedUntil && lockedUntil > new Date()) {
    throw new ErrorResponse(lockedMessage(lockedUntil), 429);
  }
  if (!user?.twoStep?.secret) throw new ErrorResponse(TOO_LATE, 401);

  const text = normalise(code);
  let used = false;
  if (/^\d{6}$/.test(text)) {
    const step = await checkTotp(open(user.twoStep.secret), text, user.twoStep.lastStep);
    if (step !== null) {
      const saved = await User.updateOne(
        {
          _id: userId,
          $or: [{ 'twoStep.lastStep': { $exists: false } }, { 'twoStep.lastStep': { $lt: step } }]
        },
        { $set: { 'twoStep.lastStep': step } }
      );
      used = saved.modifiedCount === 1;
    }
  } else {
    const saved = await User.updateOne(
      { _id: userId, 'twoStep.backupCodes': { $elemMatch: { hash: sha256(text), usedAt: null } } },
      { $set: { 'twoStep.backupCodes.$.usedAt': new Date() } }
    );
    used = saved.modifiedCount === 1;
  }

  if (!used) {
    await countWrong(row, userId);
    throw new ErrorResponse(WRONG, 401);
  }
  await User.updateOne({ _id: userId }, { $set: { 'twoStep.failedCount': 0 } });
};

export const clearTwoStep = userId => User.updateOne({ _id: userId }, { $unset: { twoStep: 1 } });
