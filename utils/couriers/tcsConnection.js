import Party from '../../models/Party.js';
import Business from '../../models/Business.js';
import ErrorResponse from '../errorResponse.js';
import { notify } from '../notify.js';
import logger from '../logger.js';
import { NOTIFICATION_TYPES, PARTY_TYPES } from '../constants.js';
import { tokenExpiry } from './tcs.js';
import { tcsAccountKey } from './tcsAccount.js';

/**
 * Everything about a TCS connection that is not a call to TCS: the facts saved with it (which TCS service, when the token
 * ends, which TCS account it is), the rule that the test service is never on real data, what happens when TCS stops accepting
 * the saved token, and the reminders before it ends. One TCS account may serve several businesses, each connected separately
 * with the same token, so a token replaced in TCS's portal breaks every one of them at once.
 */
const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const WARN_BEFORE = 30 * DAY;

/**
 * A hash of the account number — recognises two businesses on one TCS account without keeping the number in clear. It is the
 * SAME fingerprint a statement is checked against (`tcsAccountKey`), so a connection and a statement always agree. The service
 * (test or live) is ignored: it is the account that is shared.
 */
export const accountKeyOf = accountNumber => tcsAccountKey(accountNumber);

/** The test service is not real: refuse it on a business marked "Real data — protect from reset". */
export const assertTestAllowed = async (businessId, environment) => {
  if (environment !== 'test') return;
  const biz = await Business.findById(businessId).select('isProtected').lean();
  if (biz?.isProtected) {
    throw new ErrorResponse(
      'Use the TCS test service only on a test business. Parcels booked there are not real.',
      400
    );
  }
};

/** The fields saved with TCS credentials (never the credentials themselves, which go through `secretBox`). */
export const tcsFacts = ({ credentials, accountNumber, environment, labelType }) => {
  const set = { 'integration.needsReconnect': false };
  const unset = {};
  if (environment) set['integration.environment'] = environment;
  if (labelType) set['integration.labelType'] = labelType;
  if (credentials?.bearer) {
    const expiry = tokenExpiry(credentials.bearer);
    if (expiry) set['integration.tokenExpiresAt'] = expiry;
    else unset['integration.tokenExpiresAt'] = 1;
    unset['integration.expiryAlertedAt'] = 1;
  }
  if (accountNumber) {
    set['integration.accountNumber'] = accountNumber;
    set['integration.accountKey'] = accountKeyOf(accountNumber);
  }
  return { set, unset };
};

/** TCS stopped accepting the saved token: stop calling it, and tell the people who can fix it — once per business. */
export const markTcsNeedsReconnect = async party => {
  const key = party.integration?.accountKey;
  const sharing = key
    ? await Party.find({
        type: PARTY_TYPES.COURIER,
        'integration.provider': 'tcs',
        'integration.accountKey': key,
        'integration.needsReconnect': { $ne: true }
      }).select('business name')
    : party.integration?.needsReconnect
      ? []
      : [party];
  for (const p of sharing) {
    const flipped = await Party.updateOne(
      { _id: p._id, 'integration.needsReconnect': { $ne: true } },
      { $set: { 'integration.needsReconnect': true } }
    );
    if (flipped.modifiedCount !== 1) continue;
    logger.warn(
      { party: String(p._id) },
      'tcs token no longer accepted — connection needs to be saved again'
    );
    await notify({
      business: p.business,
      type: NOTIFICATION_TYPES.COURIER_ISSUE,
      title: 'TCS needs to be connected again',
      body: 'TCS no longer accepts this business’s token. A new one may have been made in the TCS portal. Paste the current token in Integrations.',
      link: '/integrations'
    }).catch(err => logger.error({ err }, 'tcs reconnect notice failed'));
  }
};

/** Once a week, from 30 days before a token ends (and after): "TCS token valid until … / has expired". */
export const warnTcsExpiry = async (now = new Date()) => {
  const due = await Party.find({
    type: PARTY_TYPES.COURIER,
    'integration.provider': 'tcs',
    'integration.tokenExpiresAt': { $lte: new Date(now.getTime() + WARN_BEFORE) },
    $or: [
      { 'integration.expiryAlertedAt': { $exists: false } },
      { 'integration.expiryAlertedAt': { $lte: new Date(now.getTime() - WEEK) } }
    ]
  }).select('business integration.tokenExpiresAt');
  for (const p of due) {
    const claimed = await Party.updateOne(
      {
        _id: p._id,
        $or: [
          { 'integration.expiryAlertedAt': { $exists: false } },
          { 'integration.expiryAlertedAt': { $lte: new Date(now.getTime() - WEEK) } }
        ]
      },
      { $set: { 'integration.expiryAlertedAt': now } }
    );
    if (claimed.modifiedCount !== 1) continue;
    const ended = p.integration.tokenExpiresAt <= now;
    await notify({
      business: p.business,
      type: NOTIFICATION_TYPES.COURIER_ISSUE,
      title: ended ? 'The TCS token has expired' : 'The TCS token ends soon',
      body: ended
        ? 'This business’s TCS token has expired. Make a new one in the TCS portal and paste it in Integrations.'
        : `This business’s TCS token ends on ${p.integration.tokenExpiresAt.toISOString().slice(0, 10)}. Make a new one in the TCS portal and paste it in Integrations.`,
      link: '/integrations'
    }).catch(err => logger.error({ err }, 'tcs expiry notice failed'));
  }
  return due.length;
};

/** How many OTHER connections are on the same TCS account (a count, never names). */
export const sharedConnections = async party => {
  const key = party.integration?.accountKey;
  if (!key) return [];
  return Party.find({
    _id: { $ne: party._id },
    type: PARTY_TYPES.COURIER,
    'integration.provider': 'tcs',
    'integration.accountKey': key
  }).select('business name');
};
