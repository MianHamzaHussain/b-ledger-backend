import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generate } from 'otplib';

import { connect, clear, disconnect } from './helpers/db.js';
import User from '../models/User.js';
import Role from '../models/Role.js';
import Session from '../models/Session.js';
import SignInTicket from '../models/SignInTicket.js';
import { protect } from '../middlewares/auth.js';
import { login, resetPassword } from '../controllers/authController.js';
import {
  verifyTwoStep,
  setupTwoStep,
  finishTwoStepSetup,
  disableTwoStep,
  startOwnTwoStep,
  finishOwnTwoStep
} from '../controllers/twoStepController.js';
import { updateSecuritySettings } from '../controllers/securitySettingsController.js';
import { resetUserTwoStep } from '../controllers/userController.js';
import { clearSettingsCache, setRequireTwoStep } from '../utils/appSettings.js';
import { newSecret, seal, newBackupCodes, twoStepDeps } from '../utils/twoStep.js';
import { twoStepRecovery } from '../utils/twoStepReset.js';
import { createSession } from '../utils/sessions.js';
import crypto from 'node:crypto';

process.env.JWT_SECRET ??= 'test-secret';
process.env.TWO_STEP_SECRET_KEY = 'a'.repeat(64);

const sent = [];
twoStepDeps.send = async mail => sent.push(mail);

before(connect);
after(disconnect);
afterEach(async () => {
  sent.length = 0;
  clearSettingsCache();
  await clear();
});

/** Run a controller; resolve { status, body, cookies } or { error }. */
const call = (handler, req) =>
  new Promise(resolve => {
    const out = { status: 200, cookies: [] };
    const res = {
      status(code) {
        out.status = code;
        return res;
      },
      cookie(name) {
        out.cookies.push(name);
        return res;
      },
      clearCookie: () => res,
      json(body) {
        resolve({ ...out, body });
      }
    };
    handler({ headers: {}, params: {}, body: {}, ...req }, res, error => resolve({ error }));
  });

const makeUser = async (extra = {}, roleExtra = {}) => {
  const role = await Role.create({ name: `R${Math.random()}`, permissions: [], ...roleExtra });
  return User.create({
    name: 'Ali',
    email: `ali${Math.random().toString(36).slice(2)}@b-ledger.pk`,
    phone: `+9230${Math.floor(10000000 + Math.random() * 89999999)}`,
    password: 'password1',
    role: role._id,
    ...extra
  });
};

const enrol = async user => {
  const secret = newSecret();
  const codes = newBackupCodes();
  await User.updateOne(
    { _id: user._id },
    {
      $set: { twoStep: { secret: seal(secret), enabledAt: new Date(), backupCodes: codes.stored } }
    }
  );
  return { secret, codes: codes.shown };
};

const signIn = user => call(login, { body: { email: user.email, password: 'password1' } });
const codeFor = (secret, offset = 0) =>
  generate({ secret, epoch: Math.floor(Date.now() / 1000) + offset });
const verify = (ticket, code) => call(verifyTwoStep, { body: { ticket, code } });

const protectedBy = token =>
  new Promise(resolve => {
    protect({ headers: { authorization: `Bearer ${token}` }, method: 'GET', body: {} }, {}, err =>
      resolve(err)
    );
  });

test('a password alone gives no token, cookie or session when two-step is on', async () => {
  const user = await makeUser();
  await enrol(user);
  const out = await signIn(user);
  assert.equal(out.body.twoStep, 'code');
  assert.equal(out.body.token, undefined);
  assert.equal(out.cookies.length, 0);
  assert.equal(await Session.countDocuments(), 0);
  assert.equal((await User.findById(user._id)).lastLogin, undefined);
});

test('the right code signs in once; the same code twice, even together, is refused', async () => {
  const user = await makeUser();
  const { secret } = await enrol(user);
  const first = (await signIn(user)).body.ticket;
  const second = (await signIn(user)).body.ticket;
  const code = await codeFor(secret);
  const [a, b] = await Promise.all([verify(first, code), verify(second, code)]);
  const winners = [a, b].filter(r => r.body?.token);
  assert.equal(winners.length, 1);
  assert.ok((await Session.findOne()).twoStepAt);
  assert.ok((await User.findById(user._id)).lastLogin);
});

test('one step either side is accepted; two steps old is not', async () => {
  const user = await makeUser();
  const { secret } = await enrol(user);
  const old = await verify((await signIn(user)).body.ticket, await codeFor(secret, -90));
  assert.equal(old.error.statusCode, 401);
  const near = await verify((await signIn(user)).body.ticket, await codeFor(secret, -30));
  assert.ok(near.body.token);
});

test('five wrong on one ticket ends it; ten in a row locks, emails once and refuses a right code', async () => {
  const user = await makeUser();
  const { secret } = await enrol(user);
  const ticket = (await signIn(user)).body.ticket;
  for (let i = 0; i < 5; i += 1) await verify(ticket, '000000');
  assert.equal((await verify(ticket, await codeFor(secret))).error.statusCode, 401);

  const again = (await signIn(user)).body.ticket;
  for (let i = 0; i < 5; i += 1) await verify(again, '000000');
  assert.equal(sent.length, 1);
  const locked = await verify((await signIn(user)).body.ticket, await codeFor(secret));
  assert.equal(locked.error.statusCode, 429);
});

test('a backup code works once, ignoring case and dashes', async () => {
  const user = await makeUser();
  const { codes } = await enrol(user);
  const typed = codes[0].toLowerCase().replace('-', '');
  assert.ok((await verify((await signIn(user)).body.ticket, typed)).body.token);
  const again = await verify((await signIn(user)).body.ticket, codes[0]);
  assert.equal(again.error.statusCode, 401);
});

test('a ticket is used once, expires, and a setup ticket is not a code ticket', async () => {
  const user = await makeUser();
  const { secret } = await enrol(user);
  const ticket = (await signIn(user)).body.ticket;
  await verify(ticket, await codeFor(secret));
  assert.equal((await verify(ticket, await codeFor(secret, 30))).error.statusCode, 401);

  const stale = (await signIn(user)).body.ticket;
  await SignInTicket.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await verify(stale, await codeFor(secret, 30))).error.statusCode, 401);

  const plain = await makeUser();
  await setRequireTwoStep(true);
  const setup = (await signIn(plain)).body.ticket;
  assert.equal((await verify(setup, '123456')).error.statusCode, 401);
});

test('setting up while signing in: the secret is saved only when the app proves it', async () => {
  const user = await makeUser();
  await setRequireTwoStep(true);
  const out = await signIn(user);
  assert.equal(out.body.twoStep, 'setup');
  const ticket = out.body.ticket;
  const started = await call(setupTwoStep, { body: { ticket } });
  assert.match(started.body.data.qr, /^data:image\/png/);
  const secret = started.body.data.key.replace(/ /g, '');
  assert.equal((await User.findById(user._id)).twoStep?.enabledAt, undefined);

  const wrong = await call(finishTwoStepSetup, { body: { ticket, code: '000000' } });
  assert.equal(wrong.error.statusCode, 401);

  const done = await call(finishTwoStepSetup, { body: { ticket, code: await codeFor(secret) } });
  assert.ok(done.body.token);
  assert.equal(done.body.backupCodes.length, 10);
  const saved = await User.findById(user._id).select('+twoStep.secret +twoStep.backupCodes');
  assert.notEqual(saved.twoStep.secret, secret, 'encrypted');
  assert.ok(saved.twoStep.backupCodes.every(c => c.hash.length === 64));
  assert.deepEqual(saved.toJSON().twoStep, undefined);
  assert.equal(saved.toJSON().twoStepOn, true);
});

test('while required, a session that never passed it is refused; one that did works', async () => {
  const user = await makeUser();
  const plain = user.getSignedJwtToken((await createSession(user._id, {}))._id);
  const passed = user.getSignedJwtToken(
    (await createSession(user._id, {}, { twoStepAt: new Date() }))._id
  );
  assert.equal(await protectedBy(plain), undefined);
  await setRequireTwoStep(true);
  assert.equal((await protectedBy(plain)).statusCode, 401);
  assert.equal(await protectedBy(passed), undefined);
});

test('a password reset link never skips the second step', async () => {
  const user = await makeUser();
  await enrol(user);
  const token = 'resettoken';
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        resetPasswordToken: crypto.createHash('sha256').update(token).digest('hex'),
        resetPasswordExpire: new Date(Date.now() + 60_000)
      }
    }
  );
  const out = await call(resetPassword, {
    params: { resettoken: token },
    body: { password: 'a-long-new-password-42' }
  });
  assert.equal(out.body.twoStep, 'code');
  assert.equal(out.body.token, undefined);
  assert.equal(await Session.countDocuments(), 0);
});

test('switching on needs the Admin’s own two-step and signs out every device without it', async () => {
  const admin = await makeUser({}, { fullAccess: true });
  const staff = await makeUser();
  await createSession(staff._id, {});
  const mine = await createSession(admin._id, {}, { twoStepAt: new Date() });
  const put = async () =>
    call(updateSecuritySettings, {
      user: await User.findById(admin._id),
      sid: mine._id,
      body: { requireTwoStep: true }
    });

  assert.equal((await put()).error.statusCode, 400, 'no two-step of their own yet');
  await enrol(admin);
  const done = await put();
  assert.equal(done.body.data.signedOut, 1);
  assert.equal(await Session.countDocuments(), 1);

  const off = await call(disableTwoStep, {
    user: await User.findById(admin._id),
    body: { password: 'password1', code: '123456' }
  });
  assert.equal(off.error.statusCode, 400, 'can not turn your own off while required');
});

test('an Admin resets another person, never themselves; the server script recovers', async () => {
  const admin = await makeUser({}, { fullAccess: true });
  const staff = await makeUser();
  await enrol(staff);
  await createSession(staff._id, {});
  const self = await call(resetUserTwoStep, {
    user: { id: String(admin._id) },
    params: { id: String(admin._id) }
  });
  assert.equal(self.error.statusCode, 400);
  await call(resetUserTwoStep, {
    user: { id: String(admin._id) },
    params: { id: String(staff._id) }
  });
  assert.equal((await User.findById(staff._id)).twoStep?.enabledAt, undefined);
  assert.equal(await Session.countDocuments({ user: staff._id }), 0);
  assert.equal(sent.length, 1);

  await enrol(staff);
  await setRequireTwoStep(true);
  await twoStepRecovery({ user: staff.email, switchOff: true });
  assert.ok((await User.findById(staff._id)).twoStep.enabledAt, 'dry run changes nothing');
  await twoStepRecovery({ user: staff.email, switchOff: true, apply: true });
  clearSettingsCache();
  assert.equal((await User.findById(staff._id)).twoStep?.enabledAt, undefined);
});

test('setting up from the account: a wrong code is a 400, never a sign-out', async () => {
  const user = await makeUser();
  const me = await User.findById(user._id);
  const started = await call(startOwnTwoStep, { user: me, body: {} });
  const wrong = await call(finishOwnTwoStep, {
    user: me,
    body: { ticket: started.body.data.ticket, code: '000000' }
  });
  assert.equal(wrong.error.statusCode, 400);
});

test('signed-in two-step bodies accept what protect stamps on them', async () => {
  const { finishTwoStepSchema, backupCodesSchema, disableTwoStepSchema, securitySettingsSchema } =
    await import('../schemas/twoStep.js');
  const ticket = 'x'.repeat(43);
  const stamped = { createdBy: 'u1', updatedBy: 'u1' };
  assert.ok(finishTwoStepSchema.safeParse({ ticket, code: '123456', ...stamped }).success);
  assert.ok(backupCodesSchema.safeParse({ code: '123456', ...stamped }).success);
  assert.ok(disableTwoStepSchema.safeParse({ password: 'p', code: '123456', ...stamped }).success);
  assert.ok(securitySettingsSchema.safeParse({ requireTwoStep: true, ...stamped }).success);
  assert.equal(
    finishTwoStepSchema.parse({ ticket, code: '123456', ...stamped }).createdBy,
    undefined
  );
});
