import express from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  login,
  logout,
  getMe,
  forgotPassword,
  resetPassword,
  updateDetails,
  updatePassword,
  refreshAccessToken,
  getSessions,
  deleteSession,
  signOutOtherSessions
} from '../controllers/authController.js';
import { protect } from '../middlewares/auth.js';
import {
  verifyTwoStep,
  setupTwoStep,
  finishTwoStepSetup,
  getTwoStep,
  startOwnTwoStep,
  finishOwnTwoStep,
  makeNewBackupCodes,
  disableTwoStep
} from '../controllers/twoStepController.js';
import {
  verifyTwoStepSchema,
  setupTwoStepSchema,
  finishTwoStepSchema,
  backupCodesSchema,
  disableTwoStepSchema
} from '../schemas/twoStep.js';
import { validate } from '../middlewares/validate.js';
import {
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  updateDetailsSchema,
  updatePasswordSchema
} from '../schemas/auth.js';

const router = express.Router();

/**
 * Credential endpoints get their own tight limiter. The global limiter
 * (1000 / 10 min) is far too generous to slow down password guessing.
 */
const credentialLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { success: false, error: 'Too many attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

/**
 * @swagger
 * /auth/login:
 *   post:
 *     summary: Log in with email or phone
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               email:    { type: string, example: "admin@b-ledger.pk" }
 *               phone:    { type: string, description: "Alternative to email" }
 *               password: { type: string, format: password }
 *     responses:
 *       200:
 *         description: Authenticated
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               token: "eyJhbGciOiJIUzI1NiIs..."
 *               mustChangePassword: false
 *       401: { description: Invalid credentials or inactive account }
 *       429: { description: Too many attempts }
 */
router.post('/login', credentialLimiter, validate(loginSchema), login);

/**
 * @swagger
 * /auth/refresh:
 *   post:
 *     summary: Exchange the httpOnly refresh cookie for a new access token
 *     tags: [Auth]
 *     description: The refresh token is read from the cookie and rotated on every call.
 *     responses:
 *       200: { description: New access token issued }
 *       401: { description: Missing, expired, or reused refresh token }
 */
// Own limiter: refresh runs on a timer + on 401, so it needs more headroom than
// the login limiter, but still bounded against refresh-token brute force.
const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false
});
router.post('/refresh', refreshLimiter, refreshAccessToken);

/**
 * @swagger
 * /auth/me:
 *   get:
 *     summary: Get the logged-in user with role and assigned businesses
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Current user }
 *       401: { description: Not authorized }
 */
router.get('/me', protect, getMe);

/**
 * @swagger
 * /auth/logout:
 *   get:
 *     summary: Log out (client discards the token)
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Logged out }
 */
router.get('/logout', protect, logout);

/**
 * @swagger
 * /auth/updatedetails:
 *   put:
 *     summary: Update own name and phone
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:  { type: string }
 *               phone: { type: string }
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Phone number already in use }
 */
router.put('/updatedetails', protect, validate(updateDetailsSchema), updateDetails);

/**
 * @swagger
 * /auth/updatepassword:
 *   put:
 *     summary: Change own password
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword, newPassword]
 *             properties:
 *               currentPassword: { type: string, format: password }
 *               newPassword:     { type: string, format: password, minLength: 8 }
 *     responses:
 *       200: { description: Password changed, new token issued }
 *       401: { description: Current password incorrect }
 */
router.put(
  '/updatepassword',
  protect,
  credentialLimiter,
  validate(updatePasswordSchema),
  updatePassword
);

/**
 * @swagger
 * /auth/forgotpassword:
 *   post:
 *     summary: Request a password reset link
 *     tags: [Auth]
 *     description: >
 *       Always returns 200 whether or not the email is registered, so the
 *       endpoint cannot be used to discover which accounts exist.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email }
 *     responses:
 *       200: { description: Reset link sent if the account exists }
 *       429: { description: Too many attempts }
 */
router.post('/forgotpassword', credentialLimiter, validate(forgotPasswordSchema), forgotPassword);

/**
 * @swagger
 * /auth/resetpassword/{resettoken}:
 *   put:
 *     summary: Set a new password using a reset or invitation token
 *     tags: [Auth]
 *     parameters:
 *       - { in: path, name: resettoken, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               password: { type: string, format: password, minLength: 8 }
 *     responses:
 *       200: { description: Password set, token issued }
 *       400: { description: Invalid or expired token }
 */
router.put(
  '/resetpassword/:resettoken',
  credentialLimiter,
  validate(resetPasswordSchema),
  resetPassword
);

/**
 * @swagger
 * /auth/sessions:
 *   get:
 *     summary: The devices this account is signed in on
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "Own sessions — browser, system, address, signed-in and last-active times; `isCurrent` marks this device" }
 */
router.get('/sessions', protect, getSessions);

/**
 * @swagger
 * /auth/sessions/sign-out-others:
 *   post:
 *     summary: Sign out every other device, keep this one
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ signedOut: n }" }
 */
// Literal path before /:id so it is not read as a session id.
router.post('/sessions/sign-out-others', protect, signOutOtherSessions);

/**
 * @swagger
 * /auth/sessions/{id}:
 *   delete:
 *     summary: Sign one device out (404 for anyone else's)
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Signed out }
 *       404: { description: Not one of your devices }
 */
router.delete('/sessions/:id', protect, deleteSession);

/** The code step has its own limit, apart from the password one. */
const codeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { success: false, error: 'Too many attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

/**
 * @swagger
 * /auth/two-step/verify:
 *   post: { summary: Finish a sign-in with a 6-digit or backup code, tags: [Auth], responses: { 200: { description: Signed in }, 401: { description: Wrong or too late }, 429: { description: Locked } } }
 * /auth/two-step/setup:
 *   post: { summary: Start setting up while signing in (QR and key), tags: [Auth], responses: { 200: { description: QR and key } } }
 * /auth/two-step/setup/finish:
 *   post: { summary: Prove the app has the key; signs in and returns backup codes once, tags: [Auth], responses: { 200: { description: Signed in } } }
 * /auth/two-step:
 *   get: { summary: Your two-step status, tags: [Auth], security: [{ bearerAuth: [] }], responses: { 200: { description: Status } } }
 *   delete: { summary: Turn your own off (password and code), tags: [Auth], security: [{ bearerAuth: [] }], responses: { 200: { description: Off } } }
 * /auth/two-step/start:
 *   post: { summary: Start setting up from your account, tags: [Auth], security: [{ bearerAuth: [] }], responses: { 200: { description: QR and key } } }
 * /auth/two-step/start/finish:
 *   post: { summary: Finish setting up from your account, tags: [Auth], security: [{ bearerAuth: [] }], responses: { 200: { description: Backup codes } } }
 * /auth/two-step/backup-codes:
 *   post: { summary: Ten new backup codes, tags: [Auth], security: [{ bearerAuth: [] }], responses: { 200: { description: Codes } } }
 */
router.post('/two-step/verify', codeLimiter, validate(verifyTwoStepSchema), verifyTwoStep);
router.post('/two-step/setup', codeLimiter, validate(setupTwoStepSchema), setupTwoStep);
router.post(
  '/two-step/setup/finish',
  codeLimiter,
  validate(finishTwoStepSchema),
  finishTwoStepSetup
);
router.get('/two-step', protect, getTwoStep);
router.post('/two-step/start', protect, startOwnTwoStep);
router.post('/two-step/start/finish', protect, validate(finishTwoStepSchema), finishOwnTwoStep);
router.post('/two-step/backup-codes', protect, validate(backupCodesSchema), makeNewBackupCodes);
router.delete('/two-step', protect, validate(disableTwoStepSchema), disableTwoStep);

export default router;
