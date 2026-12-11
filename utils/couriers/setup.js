import Party from '../../models/Party.js';
import Account from '../../models/Account.js';
import { PARTY_TYPES } from '../constants.js';
import { encryptSecret } from '../secretBox.js';
import { courierWalletFor } from '../moneyAccounts.js';
import logger from '../logger.js';
import { adapterFor } from './index.js';
import { assertTestAllowed, tcsFacts } from './tcsConnection.js';

/**
 * Add a courier in ONE step: the Khata party, the encrypted key, a test of that key, the pickup address, the
 * automatic steps and the courier's wallet account. If anything after the party is made fails, everything made
 * so far is removed, so a wrong key never leaves a half-made courier behind to be tidied up in Khata.
 *
 * What it turns on, and what it deliberately does not:
 *  - booking on, once there is a pickup address (the only one, or the person picks);
 *  - automatic delivered / returned on (two matching checks), except TCS, which is untried and starts off;
 *  - following typed-in tracking numbers on (it is on unless switched off, so nothing is written);
 *  - the wallet account made (PostEx only), but "record payments" stays OFF: it posts real money from an amount
 *    that is calculated, so a person turns it on after checking the first batch against PostEx's own statement.
 */
export const createCourier = async ({ business, body, user }) => {
  const { name, phone, note, provider, token, credentials, accountNumber, serviceCode } = body;
  // The TCS test service is never connected to a business marked as real data — checked before anything is made.
  if (provider === 'tcs') await assertTestAllowed(business, body.environment);
  const party = await Party.create({
    business,
    name,
    type: PARTY_TYPES.COURIER,
    phone,
    note,
    // A connected courier's service is its connection's; a hand-tracked one's is what the person chose (or nothing yet).
    ...(provider || body.courierService ? { courierService: provider ?? body.courierService } : {}),
    createdBy: user.id
  });
  if (!provider) {
    // Tracked by hand still gets its wallet, so receipts, courier invoices and Move money work the same either way.
    try {
      await courierWalletFor(business, party, user.id);
    } catch (err) {
      await Account.deleteMany({ business, courier: party._id }).catch(() => {});
      await Party.deleteOne({ _id: party._id }).catch(() => {});
      throw err;
    }
    return { party, addresses: [], needsPickup: false, walletMade: true };
  }

  let walletMade = false;
  try {
    const secret = credentials ? JSON.stringify(credentials) : token;
    const set = {
      'integration.provider': provider,
      courierService: provider,
      'integration.tokenEnc': encryptSecret(secret),
      'integration.hasToken': true,
      'integration.autoConfirm': provider !== 'tcs',
      updatedBy: user.id
    };
    if (provider !== 'tcs') set['integration.autoConfirmBy'] = user.id;
    if (accountNumber) set['integration.accountNumber'] = accountNumber;
    if (serviceCode) set['integration.serviceCode'] = serviceCode;
    const unset = {};
    if (provider === 'tcs') {
      const facts = tcsFacts({
        credentials,
        accountNumber,
        environment: body.environment ?? 'live',
        labelType: body.labelType
      });
      Object.assign(set, facts.set);
      Object.assign(unset, facts.unset);
    }
    await Party.updateOne(
      { _id: party._id },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
    );

    // Asking for the pickup addresses is the test: it needs a working key (and, for TCS, the account number).
    const { api } = await adapterFor(party._id, { requireEnabled: false });
    const addresses = await api.addresses();
    const ready = { 'integration.lastCheckedAt': new Date() };
    const single = addresses.length === 1 ? addresses[0] : null;
    if (single) {
      ready['integration.pickupAddressCode'] = single.addressCode;
      ready['integration.pickupAddressLabel'] = [single.address, single.cityName]
        .filter(Boolean)
        .join(', ');
      ready['integration.isEnabled'] = true;
    }
    await Party.updateOne({ _id: party._id }, { $set: ready });

    // Every courier gets its own wallet when it is connected (PostEx and TCS alike), never shared with another account.
    await courierWalletFor(business, party, user.id);
    walletMade = true;
    return {
      party: await Party.findById(party._id),
      addresses,
      needsPickup: !single,
      walletMade
    };
  } catch (err) {
    await Account.deleteMany({ business, courier: party._id }).catch(() => {});
    await Party.deleteOne({ _id: party._id }).catch(() => {});
    logger.warn({ provider, err: err.message }, 'courier not added: setup failed and was undone');
    throw err;
  }
};
