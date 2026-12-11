import { COURIER_SERVICES } from '../constants.js';

/**
 * Whose paper a courier party is for: `postex`, `tcs` or `other` — or null when nobody has said and the name does not
 * tell. In order: what the person chose (or the connection set), the connected service, then a guess from the name.
 * The name guess is only a fallback for couriers added before the choice existed; it is never saved by itself.
 */
export const courierServiceOf = party => {
  if (!party) return null;
  if (party.courierService) return party.courierService;
  if (party.integration?.provider) return party.integration.provider;
  const name = party.name || '';
  if (/tcs/i.test(name)) return COURIER_SERVICES.TCS;
  // "PostEx", "Post Ex", "Post-Ex", "Post X" — the way people actually write it.
  if (/post\s*-?\s*e?x/i.test(name)) return COURIER_SERVICES.POSTEX;
  return null;
};
