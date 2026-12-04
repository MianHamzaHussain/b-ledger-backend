import crypto from 'node:crypto';

/**
 * A stable fingerprint of a TCS account number, so a statement can be checked against the account a courier is for without
 * keeping the number: `sha256('tcs:' + number)`. The one function every TCS feature uses (statements here, the connection
 * later), so the two always agree.
 */
export const tcsAccountKey = accountNumber =>
  crypto
    .createHash('sha256')
    .update(
      `tcs:${String(accountNumber ?? '')
        .trim()
        .toUpperCase()}`
    )
    .digest('hex');
