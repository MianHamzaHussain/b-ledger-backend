import mongoose from 'mongoose';
import AccessLog from '../models/AccessLog.js';
import logger from '../utils/logger.js';

const idOrUndefined = value =>
  typeof value === 'string' && mongoose.isValidObjectId(value) ? value : undefined;

/**
 * Record that this person opened customers' personal data (`kind`, one of `ACCESS_KINDS`). Mounted on a route after
 * `can()` / `loadScoped()`; it writes once the reply has gone, and only for a reply that succeeded, so a refused or
 * failed request is not counted as a look. A failed write is logged and never reaches the person.
 */
export const logAccess = kind => (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 400 || !req.user) return;
    const resource = req.resource;
    AccessLog.create({
      user: req.user._id ?? req.user.id,
      kind,
      business:
        resource?.business ??
        idOrUndefined(req.query?.business) ??
        idOrUndefined(req.body?.business),
      ref: resource?._id,
      ip: req.ip
    }).catch(err => logger.warn({ err, kind }, 'access log not written'));
  });
  next();
};
