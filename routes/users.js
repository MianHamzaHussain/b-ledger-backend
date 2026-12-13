import express from 'express';
import { protect } from '../middlewares/auth.js';
import { can } from '../middlewares/permissions.js';
import { loadUser, scopeUsers } from '../middlewares/delegation.js';
import advancedResults from '../middlewares/advancedResults.js';
import { validate } from '../middlewares/validate.js';
import User from '../models/User.js';
import { userCreateSchema, userUpdateSchema } from '../schemas/users.js';
import {
  getUsers,
  resetUserTwoStep,
  getUser,
  createUser,
  updateUser,
  deleteUser,
  reinviteUser,
  getPresence,
  getUserSessions,
  deleteUserSession,
  signOutUserEverywhere
} from '../controllers/userController.js';

const router = express.Router();

router.use(protect);

/**
 * @swagger
 * /users/{id}/reinvite:
 *   post:
 *     summary: Resend a user's invitation with a fresh 24h link
 *     tags: [Users]
 *     description: Only valid for accounts that have never signed in.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Invitation resent; `emailSent` reports delivery }
 *       400: { description: User has already activated their account }
 *       404: { description: User not found }
 */
// Literal sub-path before the parameterised /:id routes.
/**
 * @swagger
 * /users/{id}/two-step/reset:
 *   post: { summary: Reset a person's two-step sign-in (lost phone), tags: [Users], security: [{ bearerAuth: [] }], responses: { 200: { description: Reset and signed out }, 404: { description: Not found or not yours } } }
 */
router.post(
  '/:id/two-step/reset',
  can('users', 'update'),
  loadUser({ manage: true }),
  resetUserTwoStep
);

router.post('/:id/reinvite', can('users', 'create'), loadUser({ manage: true }), reinviteUser);

/**
 * @swagger
 * /users/{id}/sessions:
 *   get:
 *     summary: The devices a user is signed in on (browser, system, address, last active)
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The user's sessions }
 *       403: { description: Not allowed to manage an Admin's sign-ins }
 *       404: { description: User not found }
 */
router.get('/:id/sessions', can('users', 'update'), loadUser({ manage: true }), getUserSessions);

/**
 * @swagger
 * /users/{id}/sessions/{sid}:
 *   delete:
 *     summary: Sign one of a user's devices out
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: sid, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Signed out }
 *       404: { description: Not one of that user's devices }
 */
router.delete(
  '/:id/sessions/:sid',
  can('users', 'update'),
  loadUser({ manage: true }),
  deleteUserSession
);

/**
 * @swagger
 * /users/{id}/sign-out-all:
 *   post:
 *     summary: Sign a user out of every device
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ signedOut: n }" }
 */
router.post(
  '/:id/sign-out-all',
  can('users', 'update'),
  loadUser({ manage: true }),
  signOutUserEverywhere
);

/**
 * @swagger
 * /users/presence:
 *   get:
 *     summary: Ids of the users with a live connection right now
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ online: [userId] }" }
 *       403: { description: Missing users:read permission }
 */
router.get('/presence', can('users', 'read'), scopeUsers, getPresence);

/**
 * @swagger
 * /users:
 *   get:
 *     summary: Get all users
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [active, inactive] } }
 *       - { in: query, name: page,   schema: { type: integer } }
 *       - { in: query, name: limit,  schema: { type: integer } }
 *     responses:
 *       200:
 *         description: List of users
 *       403:
 *         description: Missing users:read permission
 *   post:
 *     summary: Create a user and email them an invitation
 *     tags: [Users]
 *     description: >
 *       No password is accepted or generated for the caller to pass on. The
 *       user receives a single-use link and sets their own password.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, phone, role]
 *             properties:
 *               name:  { type: string, example: "Ali Raza" }
 *               email: { type: string, format: email, example: "ali@b-ledger.pk" }
 *               phone: { type: string, example: "+923001234567" }
 *               role:  { type: string, description: "Role ObjectId" }
 *               assignedBusinesses:
 *                 type: array
 *                 items: { type: string }
 *                 description: Business ObjectIds this user works on
 *               permissionOverrides:
 *                 type: array
 *                 description: Per-user grant/deny deltas on top of the role
 *                 items:
 *                   type: object
 *                   properties:
 *                     resource: { type: string, example: businesses }
 *                     actions:  { type: array, items: { type: string }, example: [read] }
 *                     effect:   { type: string, enum: [grant, deny] }
 *                     scope:    { type: string, enum: [all, own] }
 *     responses:
 *       201:
 *         description: User created; `emailSent` reports invite delivery
 *       400:
 *         description: Validation error or invalid role
 *       403:
 *         description: Missing users:create permission, or assigning Admin without being one
 */
router
  .route('/')
  .get(
    can('users', 'read'),
    scopeUsers,
    advancedResults(User, 'role', ['name', 'email', 'phone']),
    getUsers
  )
  .post(can('users', 'create'), validate(userCreateSchema), createUser);

/**
 * @swagger
 * /users/{id}:
 *   get:
 *     summary: Get single user
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: User }
 *       404: { description: User not found }
 *   put:
 *     summary: Update a user
 *     tags: [Users]
 *     description: Passwords cannot be set here; users change their own via /auth/updatepassword.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: User updated }
 *       403: { description: Not authorized to assign the Admin role }
 *   delete:
 *     summary: Delete a user
 *     tags: [Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: User deleted }
 *       400: { description: Cannot delete your own account }
 */
router
  .route('/:id')
  .get(can('users', 'read'), loadUser(), getUser)
  .put(can('users', 'update'), loadUser({ manage: true }), validate(userUpdateSchema), updateUser)
  .delete(can('users', 'delete'), loadUser({ manage: true }), deleteUser);

export default router;
