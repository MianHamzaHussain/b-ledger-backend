import { courierServiceOf } from './service.js';

// What a courier's own numbers look like, from real parcels (PostEx: 14 digits, e.g. 22452570010404;
// TCS: 12 digits, e.g. 776667025080). Used only to ask before saving — a courier may change its format.
const SHAPES = { postex: /^\d{14}$/, tcs: /^\d{12}$/ };
const NAMES = { postex: 'PostEx', tcs: 'TCS' };

/** 'postex' | 'tcs' | null — whose number this looks like. */
export const looksLike = number => {
  const clean = String(number ?? '').replace(/\s+/g, '');
  return Object.keys(SHAPES).find(service => SHAPES[service].test(clean)) ?? null;
};

/**
 * A sentence when `number` looks like a different known service's than the courier's own, else null. A courier
 * that is neither PostEx nor TCS (or not yet said) is never checked.
 */
export const otherCourierNumber = (number, party) => {
  const service = courierServiceOf(party);
  if (!service || !SHAPES[service]) return null;
  const shape = looksLike(number);
  if (!shape || shape === service) return null;
  const clean = String(number).replace(/\s+/g, '');
  return `${clean} looks like a ${NAMES[shape]} number, but this order goes with ${party.name}. Check the slip. If it is right, save again and confirm.`;
};
