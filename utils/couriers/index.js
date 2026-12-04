import Party from '../../models/Party.js';
import ErrorResponse from '../errorResponse.js';
import { decryptSecret } from '../secretBox.js';
import { createPostex } from './postex.js';
import { createTcs } from './tcs.js';
import { markTcsNeedsReconnect } from './tcsConnection.js';

/**
 * The courier services the app can talk to. `courierDeps.fetchImpl` is the only door to the network:
 * tests replace it, so nothing in the suite can reach a real courier or book a real parcel.
 */
export const courierDeps = { fetchImpl: (...args) => fetch(...args) };

const PROVIDERS = { postex: createPostex, tcs: createTcs };

/** How a courier is named to a person — the one place that knows. */
export const PROVIDER_NAMES = { postex: 'PostEx', tcs: 'TCS' };
export const providerName = provider => PROVIDER_NAMES[provider] ?? 'This courier';

/**
 * What the "Add courier" form shows for each service — the one list the form is built from, so a new courier is
 * one entry here (plus its adapter), not a new screen. `fields` are what a person types; secrets are never read back.
 */
export const PROVIDER_FORMS = {
  postex: {
    label: 'PostEx',
    fields: [{ name: 'token', label: 'PostEx API key', secret: true }],
    note: 'PostEx → Merchant portal → Settings → API key.'
  },
  tcs: {
    label: 'TCS',
    fields: [
      {
        name: 'environment',
        label: 'Service',
        choices: [
          { value: 'live', label: 'Live' },
          { value: 'test', label: 'Test service (parcels are not real)' }
        ],
        default: 'live'
      },
      { name: 'bearer', label: 'TCS token', secret: true },
      { name: 'username', label: 'Username' },
      { name: 'password', label: 'Password', secret: true },
      { name: 'accountNumber', label: 'TCS account number' },
      {
        name: 'serviceCode',
        label: 'Service type',
        choices: [
          { value: 'O', label: 'Express' },
          { value: 'D', label: 'Economy Express' },
          { value: 'OLE', label: 'Overland' }
        ],
        default: 'O'
      },
      {
        name: 'labelType',
        label: 'Label',
        choices: [
          { value: '1', label: '3 copies on A4' },
          { value: '2', label: '1 copy on A4' },
          { value: '3', label: '6×4 label' }
        ],
        default: '1'
      }
    ],
    note: 'Get the token in the TCS portal: your name → Get Bearer Token. Making a new one stops the old one.'
  }
};

/**
 * Point the adapter at a stand-in service (a local fake, for demos and recordings) — never in
 * production, where a changed address would send real keys somewhere else.
 */
const testBase = provider => {
  if (process.env.NODE_ENV === 'production') return {};
  if (provider === 'tcs' && process.env.TCS_BASE_URL) return { base: process.env.TCS_BASE_URL };
  if (provider === 'postex' && process.env.POSTEX_BASE_URL) {
    return { base: process.env.POSTEX_BASE_URL, adviceBase: process.env.POSTEX_BASE_URL };
  }
  return {};
};

/**
 * The adapter for a courier party that is connected AND switched on (`requireEnabled: false` is for
 * the Test button, which must work before booking is turned on), or a 400 saying why not. Re-reads the party
 * with its saved key (hidden from every normal read), decrypts it for this one call, and hands the
 * key only to the adapter.
 */
/** The adapter for one saved connection (`link` is the party's `integration`), with its key already decrypted. */
export const makeAdapter = (link, token) => {
  const make = PROVIDERS[link.provider];
  if (!make) throw new ErrorResponse(`${link.provider} is not supported yet`, 400);
  return make({
    token,
    // TCS also needs the shop's account number, its service and where it books from; PostEx ignores all of them.
    account: link.accountNumber,
    service: link.serviceCode,
    environment: link.environment,
    labelType: link.labelType,
    costCenter: link.pickupAddressCode,
    fetchImpl: courierDeps.fetchImpl,
    ...testBase(link.provider)
  });
};

const RECONNECT =
  "This business's TCS token no longer works. A new one may have been made in the TCS portal. Paste the current token in Integrations.";

/**
 * The adapter for a courier party that is connected AND switched on (`requireEnabled: false` is for
 * the Test button, which must work before booking is turned on), or a 400 saying why not. Re-reads the party
 * with its saved key (hidden from every normal read), decrypts it for this one call, and hands the
 * key only to the adapter. A TCS connection TCS has stopped accepting is not called again until it is saved again,
 * and the first refusal marks it (and every business on the same TCS account) as needing the new token.
 */
export const adapterFor = async (partyId, { requireEnabled = true } = {}) => {
  const party = await Party.findById(partyId).select('+integration.tokenEnc');
  const link = party?.integration;
  if (!link?.provider || !link.tokenEnc || (requireEnabled && !link.isEnabled)) {
    throw new ErrorResponse('This courier is not connected to its service', 400);
  }
  if (link.provider === 'tcs' && link.needsReconnect) throw new ErrorResponse(RECONNECT, 400);
  const api = makeAdapter(link, decryptSecret(link.tokenEnc));
  if (link.provider !== 'tcs') return { provider: link.provider, party, api };
  const guarded = Object.fromEntries(
    Object.entries(api).map(([name, fn]) => [
      name,
      typeof fn === 'function'
        ? async (...args) => {
            try {
              return await fn(...args);
            } catch (err) {
              if (err?.unauthorized) await markTcsNeedsReconnect(party);
              throw err;
            }
          }
        : fn
    ])
  );
  return { provider: link.provider, party, api: guarded };
};
