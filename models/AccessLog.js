import mongoose from 'mongoose';
import { ACCESS_KINDS } from '../utils/constants.js';

/** How long an access record is kept — long enough to answer "who looked at this customer last year?". */
export const ACCESS_LOG_DAYS = 365;

/**
 * One time a person opened customers' personal data: an order or customer, a list of them, an export, a printed slip.
 * Written after the reply was sent (`middlewares/logAccess.js`), so it never slows or blocks the screen; read only by an
 * Admin (`GET /system/access-log`). It holds who, what and when — never the customer's own details, so the log is not a
 * second copy of the data it watches. Shopify's protected-customer-data rules ask for this.
 */
const AccessLogSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.ObjectId, ref: 'User', required: true },
  kind: { type: String, enum: ACCESS_KINDS, required: true },
  business: { type: mongoose.Schema.ObjectId, ref: 'Business' },
  /** The order or customer opened; absent for a list or an export. */
  ref: { type: mongoose.Schema.ObjectId },
  ip: { type: String },
  at: { type: Date, default: Date.now }
});

AccessLogSchema.index({ at: 1 }, { expireAfterSeconds: ACCESS_LOG_DAYS * 24 * 60 * 60 });
AccessLogSchema.index({ business: 1, at: -1 });
AccessLogSchema.index({ user: 1, at: -1 });
AccessLogSchema.index({ ref: 1, at: -1 });

export default mongoose.model('AccessLog', AccessLogSchema);
