import Party from '../models/Party.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import logger from '../utils/logger.js';
import { encryptSecret } from '../utils/secretBox.js';
import { adapterFor, makeAdapter } from '../utils/couriers/index.js';
import { assertTestAllowed, sharedConnections, tcsFacts } from '../utils/couriers/tcsConnection.js';
import { inScope } from '../utils/scope.js';
import { connectionView } from '../utils/couriers/connectionView.js';
import { PARTY_TYPES } from '../utils/constants.js';
import { ensureCourierWallets } from '../utils/moneyAccounts.js';

/**
 * A courier's connection to its own service (PostEx and TCS): the key, which pickup address to book
 * from, and whether booking is on. Admin only, and the key only ever goes IN — no response, log or
 * screen shows it, only whether one is saved.
 *
 * @route  GET    /api/v1/parties/:id/connection
 * @route  PUT    /api/v1/parties/:id/connection
 * @route  POST   /api/v1/parties/:id/connection/test
 * @route  DELETE /api/v1/parties/:id/connection
 */
/** A connection as the screen reads it, with how many other businesses use the same TCS account. */
const viewWithSharing = async party => ({
  ...connectionView(party),
  sharedWith: (await sharedConnections(party)).length
});

const ensureCourier = party => {
  if (party.type !== PARTY_TYPES.COURIER) {
    throw new ErrorResponse('Only a courier can be connected to a courier service', 400);
  }
};

export const getConnection = asyncHandler(async (req, res) => {
  ensureCourier(req.resource);
  res.status(200).json({ success: true, data: await viewWithSharing(req.resource) });
});

export const saveConnection = asyncHandler(async (req, res) => {
  const party = req.resource;
  ensureCourier(party);
  const { provider, pickupAddressCode, pickupAddressLabel, isEnabled, credentials } = req.body;
  const { accountNumber, serviceCode } = req.body;
  let { autoConfirm } = req.body;
  const { recordPayments, adoptTyped, extraTaxChoice } = req.body;
  const chosen = provider ?? party.integration?.provider;
  // What the person said this courier is stays the one answer: another courier has no service to connect to, and
  // a courier set as one service is not connected as the other.
  if (provider && party.courierService && party.courierService !== provider) {
    throw new ErrorResponse(
      party.courierService === 'other'
        ? `${party.name} is set as another courier, which B Ledger can not connect. Change it to PostEx or TCS first.`
        : `${party.name} is set as ${party.courierService === 'tcs' ? 'TCS' : 'PostEx'}. Change that first to connect it to ${provider === 'tcs' ? 'TCS' : 'PostEx'}.`,
      400
    );
  }
  // PostEx has one key; TCS signs in with four values, kept together as one encrypted secret.
  if (credentials && chosen !== 'tcs') {
    throw new ErrorResponse(
      'Only TCS signs in with a client id, secret, username and password',
      400
    );
  }
  if (req.body.token && chosen === 'tcs') {
    throw new ErrorResponse('TCS signs in with its token, a username and a password', 400);
  }
  const token = credentials ? JSON.stringify(credentials) : req.body.token;

  // TCS: the test service never goes on real data, and a new token is tried before anything is saved — a wrong one
  // saves nothing and says why, and the old one keeps working.
  const environment =
    req.body.environment ??
    (chosen === 'tcs' ? (party.integration?.environment ?? 'live') : undefined);
  const tcsAccount = accountNumber ?? party.integration?.accountNumber;
  let facts = { set: {}, unset: {} };
  if (chosen === 'tcs') {
    if (req.body.environment !== undefined || credentials) {
      await assertTestAllowed(party.business, environment);
    }
    if (credentials) {
      try {
        await makeAdapter(
          {
            ...party.integration?.toObject(),
            provider: 'tcs',
            accountNumber: tcsAccount,
            environment
          },
          token
        ).addresses();
      } catch (err) {
        throw new ErrorResponse(err.message, 400);
      }
    }
    facts = tcsFacts({
      credentials,
      accountNumber,
      environment: req.body.environment,
      labelType: req.body.labelType
    });
    // Saving the same account number again must not clear a refusal unless a new token came with it.
    if (!credentials) delete facts.set['integration.needsReconnect'];
  }

  // Field by field, never the whole `integration` object: the saved key is hidden from this read
  // (select:false), so rewriting the object would silently delete it.
  const set = { updatedBy: req.user.id, ...facts.set };
  const unset = { ...facts.unset };
  if (provider) {
    set['integration.provider'] = provider;
    // A connected courier's wallet takes that service's paper; what was chosen for a hand-tracked one is replaced.
    set.courierService = provider;
  }
  // A connection made from now on starts with automatic delivered / returned ON (two matching checks);
  // an existing one is not changed silently — an admin turns it on with one click.
  // TCS is new and not yet proven against the live service: it starts OFF and a person turns it on.
  if (provider && !party.integration?.provider && autoConfirm === undefined) {
    autoConfirm = provider !== 'tcs';
  }
  if (autoConfirm !== undefined) {
    set['integration.autoConfirm'] = autoConfirm;
    if (autoConfirm) set['integration.autoConfirmBy'] = req.user.id;
    else unset['integration.autoConfirmBy'] = 1;
  }
  if (recordPayments !== undefined) {
    if (recordPayments && !token && !party.integration?.hasToken) {
      throw new ErrorResponse('Save the key before recording its payments', 400);
    }
    set['integration.recordPayments'] = recordPayments;
    if (recordPayments) set['integration.recordPaymentsBy'] = req.user.id;
    else unset['integration.recordPaymentsBy'] = 1;
  }
  if (adoptTyped !== undefined) set['integration.adoptTyped'] = adoptTyped;
  if (extraTaxChoice !== undefined) {
    if (chosen !== 'tcs') throw new ErrorResponse('Only TCS has an extra tax to place', 400);
    set['integration.extraTaxChoice'] = extraTaxChoice;
  }
  if (token) {
    set['integration.tokenEnc'] = encryptSecret(token);
    set['integration.hasToken'] = true;
    unset['integration.lastError'] = 1;
  }
  if (accountNumber !== undefined) {
    if (accountNumber) set['integration.accountNumber'] = accountNumber;
    else unset['integration.accountNumber'] = 1;
  }
  if (serviceCode !== undefined) {
    if (serviceCode) set['integration.serviceCode'] = serviceCode;
    else unset['integration.serviceCode'] = 1;
  }
  if (pickupAddressCode !== undefined) {
    if (pickupAddressCode) set['integration.pickupAddressCode'] = pickupAddressCode;
    else unset['integration.pickupAddressCode'] = 1;
  }
  if (pickupAddressLabel !== undefined) {
    if (pickupAddressLabel) set['integration.pickupAddressLabel'] = pickupAddressLabel;
    else unset['integration.pickupAddressLabel'] = 1;
  }
  if (isEnabled !== undefined) {
    if (isEnabled && !token && !party.integration?.hasToken) {
      throw new ErrorResponse('Save the key before turning booking on', 400);
    }
    set['integration.isEnabled'] = isEnabled;
  }

  await Party.updateOne(
    { _id: party._id },
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
  );
  logger.info(
    {
      userId: req.user.id,
      party: String(party._id),
      provider: provider ?? party.integration?.provider
    },
    'courier connection saved'
  );

  // One TCS account can serve several businesses, each connected separately with the same token: a new token may be saved
  // for the others too — only for businesses this person manages.
  const alsoUpdated = [];
  if (chosen === 'tcs' && credentials && req.body.alsoUpdate?.length) {
    const others = await sharedConnections(party);
    for (const other of others.filter(o => req.body.alsoUpdate.includes(String(o._id)))) {
      if (!inScope(req, String(other.business))) continue;
      await Party.updateOne(
        { _id: other._id },
        {
          $set: {
            'integration.tokenEnc': encryptSecret(token),
            'integration.hasToken': true,
            ...facts.set,
            updatedBy: req.user.id
          },
          ...(Object.keys(facts.unset).length ? { $unset: facts.unset } : {})
        }
      );
      alsoUpdated.push(String(other._id));
    }
  }

  // Connected from the Khata (or the token saved for another business on the account): its wallet exists from now on.
  await ensureCourierWallets({ _id: { $in: [party._id, ...alsoUpdated] } });

  const saved = await Party.findById(party._id);
  res.status(200).json({
    success: true,
    data: { ...(await viewWithSharing(saved)), alsoUpdated }
  });
});

/** Ask the courier something harmless with the saved key: its pickup addresses. */
export const testConnection = asyncHandler(async (req, res, next) => {
  ensureCourier(req.resource);
  const { api, party } = await adapterFor(req.resource._id, { requireEnabled: false });
  try {
    const addresses = await api.addresses();
    await Party.updateOne(
      { _id: party._id },
      { $set: { 'integration.lastCheckedAt': new Date() }, $unset: { 'integration.lastError': 1 } }
    );
    res.status(200).json({ success: true, data: { addresses } });
  } catch (err) {
    await Party.updateOne(
      { _id: party._id },
      { $set: { 'integration.lastCheckedAt': new Date(), 'integration.lastError': err.message } }
    );
    next(err);
  }
});

export const removeConnection = asyncHandler(async (req, res) => {
  ensureCourier(req.resource);
  await Party.updateOne(
    { _id: req.resource._id },
    { $unset: { integration: 1 }, $set: { updatedBy: req.user.id } }
  );
  logger.info(
    { userId: req.user.id, party: String(req.resource._id) },
    'courier connection removed'
  );
  res.status(200).json({ success: true, data: connectionView({}) });
});
