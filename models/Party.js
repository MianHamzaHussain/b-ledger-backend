import mongoose from 'mongoose';
import { COURIER_SERVICES, PARTY_TYPES } from '../utils/constants.js';

/**
 * A person or company the business has a running account with — a supplier or
 * tailor we owe, a reseller who owes us, an employee, a courier, or a walk-in
 * customer we've extended credit to. This is the "against his name" record.
 *
 * A party has no stored balance: it is derived from the journal lines tagged to
 * it (see utils/ledger.js `partyBalance`), so it can never fall out of step with
 * the books. Opening balances at cutover are posted as an opening journal entry,
 * not written here.
 */
const PartySchema = new mongoose.Schema(
  {
    business: {
      type: mongoose.Schema.ObjectId,
      ref: 'Business',
      required: [true, 'Please select a business']
    },
    name: {
      type: String,
      required: [true, 'Please add a name'],
      trim: true,
      maxlength: [100, 'Name can not be more than 100 characters']
    },
    type: {
      type: String,
      enum: Object.values(PARTY_TYPES),
      required: [true, 'Please choose a party type']
    },
    phone: { type: String, trim: true },
    /** Courier only: whose receipts and statements this courier's wallet takes (postex · tcs · other). */
    courierService: { type: String, enum: Object.values(COURIER_SERVICES) },
    /** Merchant/account id with the party — mainly a courier account number. */
    accountId: {
      type: String,
      trim: true,
      maxlength: [60, 'Account ID can not be more than 60 characters']
    },
    note: {
      type: String,
      trim: true,
      maxlength: [200, 'Note can not be more than 200 characters']
    },
    isActive: { type: Boolean, default: true },
    /**
     * Courier only: the money account its payments usually land in ("TCS pays
     * into Meezan"). Remembered from its last invoice so the next one starts there.
     */
    defaultMoneyAccount: { type: mongoose.Schema.ObjectId, ref: 'Account' },
    /** A TCS courier: which TCS account its statements are for (a hash of the account number), set by the first statement. */
    statementAccountKey: { type: String },
    /**
     * Courier only: its connection to the courier's own service (PostEx), so a parcel can be booked
     * and tracked without typing. The key is saved encrypted (utils/secretBox.js), hidden from every
     * normal read (`select: false`), and no endpoint ever returns it — only `hasToken`.
     */
    integration: {
      provider: { type: String, enum: ['postex', 'tcs'] },
      tokenEnc: { type: String, select: false },
      hasToken: { type: Boolean, default: false },
      isEnabled: { type: Boolean, default: false },
      /** TCS only: the shop's TCS account number, and the service code bookings use (default "O"). */
      accountNumber: { type: String, trim: true },
      serviceCode: { type: String, trim: true },
      /** TCS only: which TCS service — 'test' (devconnect, parcels are not real) or 'live'. Absent = live. */
      environment: { type: String, enum: ['test', 'live'] },
      /** TCS only: when the saved token ends (its own expiry date, read once at save), and the last weekly reminder. */
      tokenExpiresAt: { type: Date },
      expiryAlertedAt: { type: Date },
      /** TCS only: the label — 1 = 3 copies on A4 (default), 2 = 1 copy on A4, 3 = 6×4. */
      labelType: { type: Number, enum: [1, 2, 3] },
      /** TCS only: TCS stopped accepting the saved token (replaced in its portal, or expired) — saved again to clear. */
      needsReconnect: { type: Boolean },
      /** TCS only: a hash of the account number, to recognise businesses sharing one TCS account. */
      accountKey: { type: String },
      /** Which of the merchant's pickup addresses (TCS: cost centers) to book from. */
      pickupAddressCode: { type: String, trim: true },
      pickupAddressLabel: { type: String, trim: true },
      lastCheckedAt: { type: Date },
      lastError: { type: String },
      /**
       * Mark a parcel delivered / returned by itself once the courier has said so on two checks in a row
       * (it posts sales, cost and stock, and can not be taken back). On for a connection made from now on;
       * an older connection stays off until an admin turns it on. `autoConfirmBy` is the person who turned
       * it on — the books name them as the one who posted, the order's timeline says it was automatic.
       */
      autoConfirm: { type: Boolean },
      autoConfirmBy: { type: mongoose.Schema.ObjectId, ref: 'User' },
      /**
       * Record the courier's payments into its own wallet account when it says a parcel is paid. Off until
       * an admin has checked the first batch against the courier's statement (the amount is calculated).
       */
      recordPayments: { type: Boolean },
      /** Take over a tracking number typed on a dispatched order when the courier knows that parcel. On unless set false. */
      adoptTyped: { type: Boolean },
      recordPaymentsBy: { type: mongoose.Schema.ObjectId, ref: 'User' },
      /** TCS: where TCS's extra non-filer tax goes when its payments are recorded — owed (TCS owes it back), advance, cost. */
      extraTaxChoice: { type: String, enum: ['owed', 'advance', 'cost'] }
    },
    createdBy: { type: mongoose.Schema.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);

PartySchema.index({ business: 1, name: 1 });
PartySchema.index({ business: 1, type: 1 });

// Belt and braces: the key is select:false already, and is stripped from any JSON as well.
PartySchema.set('toJSON', {
  transform: (doc, ret) => {
    if (ret.integration) delete ret.integration.tokenEnc;
    return ret;
  }
});

export default mongoose.model('Party', PartySchema);
