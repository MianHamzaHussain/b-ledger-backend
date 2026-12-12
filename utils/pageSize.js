/** Rows per load for every list that loads more on scroll, newest first. Search boxes keep their own 5. */
export const PAGE_SIZE = 10;
/** The most any list will answer with, whatever is asked (a few screens load a small whole list on purpose). */
export const MAX_PAGE_SIZE = 100;

/** A `?limit=` as an integer in 1…MAX_PAGE_SIZE; anything else becomes the fallback. */
export const pageLimit = (raw, { fallback = PAGE_SIZE } = {}) => {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, MAX_PAGE_SIZE);
};
