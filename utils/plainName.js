/**
 * A name compared the way a person reads it: case, spacing and the many look-alike dashes ("Noor-e-Ain" typed with an
 * en dash is still Noor-e-Ain) do not make two names different. Used to match Shopify lines to stock, and to keep one
 * brand from existing twice under different spellings.
 */
export const plainName = text =>
  String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
