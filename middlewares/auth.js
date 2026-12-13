import jwt from 'jsonwebtoken';
import asyncHandler from './asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import User from '../models/User.js';
import { touchActive } from '../utils/presence.js';
import { liveSession, touchSession } from '../utils/sessions.js';
import { getSecurity } from '../utils/appSettings.js';

/**
 * The only routes a person with a temporary password may use. Everything else is refused until they set
 * their own — on the server, because the screen's redirect alone can be skipped by calling the API.
 */
const ALLOWED_WITH_TEMPORARY_PASSWORD = new Set([
  'GET /api/v1/auth/me',
  'PUT /api/v1/auth/updatepassword',
  'GET /api/v1/auth/logout'
]);

const allowedWithTemporaryPassword = req => {
  const path = String(req.originalUrl ?? '')
    .split('?')[0]
    .replace(/\/+$/, '')
    .toLowerCase();
  return ALLOWED_WITH_TEMPORARY_PASSWORD.has(`${req.method} ${path}`);
};

/**
 * Verifies the Bearer token and loads the user WITH their role populated —
 * `can()` needs role.permissions and role.fullAccess on every request.
 */
const protect = asyncHandler(async (req, res, next) => {
  let token;

  if (req.headers.authorization?.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return next(new ErrorResponse('Not authorized to access this route', 401));
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return next(new ErrorResponse('Not authorized to access this route', 401));
  }

  req.user = await User.findById(decoded.id)
    .select('+tokenVersion +mustChangePassword')
    .populate('role');

  if (!req.user) {
    return next(new ErrorResponse('Not authorized to access this route', 401));
  }

  // Revocation check: a token minted before the user's tokenVersion was bumped
  // (logout, password change, forced sign-out) is dead. Nullish-coalesce to 0 so
  // tokens issued before this field existed still validate against the default.
  if ((decoded.tokenVersion ?? 0) !== (req.user.tokenVersion ?? 0)) {
    return next(new ErrorResponse('Not authorized to access this route', 401));
  }

  if (req.user.status === 'inactive') {
    return next(new ErrorResponse('Your account is inactive. Please contact administrator.', 401));
  }

  // The device this token was issued to must still be signed in: signing one device out (or an
  // admin removing it) deletes its Session, and that kills its token on the very next request.
  // Every token carries `sid`; one without it is refused.
  const session = decoded.sid ? await liveSession(decoded.sid, req.user._id) : null;
  if (!session) {
    return next(new ErrorResponse('Not authorized to access this route', 401));
  }
  // While two-step is required, a device that never passed it is not fully signed in.
  if (!session.twoStepAt && (await getSecurity()).requireTwoStep) {
    return next(new ErrorResponse('Not authorized to access this route', 401));
  }
  req.sid = decoded.sid;
  touchSession(decoded.sid, req);

  if (req.user.mustChangePassword && !allowedWithTemporaryPassword(req)) {
    return next(new ErrorResponse('Change your password first.', 403));
  }

  touchActive(req.user.id);

  // Audit fields are stamped here so no controller has to remember to.
  // Assigning after auth also means a client cannot forge them via the body.
  // Express 5 leaves req.body undefined on a bodiless request (e.g. the
  // POST /users/:id/reinvite action), so default it before stamping.
  if (req.method === 'POST') {
    if (!req.body) req.body = {};
    req.body.createdBy = req.user.id;
  } else if (req.method === 'PUT' || req.method === 'PATCH') {
    if (!req.body) req.body = {};
    req.body.updatedBy = req.user.id;
  }

  next();
});

export { protect };
