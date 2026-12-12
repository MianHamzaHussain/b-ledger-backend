import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { connect, clear, disconnect } from './helpers/db.js';
import User from '../models/User.js';
import Role from '../models/Role.js';
import { protect } from '../middlewares/auth.js';
import { createSession } from '../utils/sessions.js';
import { authenticateSocketToken } from '../utils/socket.js';

process.env.JWT_SECRET ??= 'test-secret';

before(connect);
after(disconnect);
afterEach(clear);

const runProtect = (token, method, originalUrl) =>
  new Promise(resolve => {
    const req = { headers: { authorization: `Bearer ${token}` }, method, originalUrl, body: {} };
    protect(req, {}, err => resolve(err));
  });

const setup = async () => {
  const role = await Role.create({ name: 'Tester', permissions: [] });
  const user = await User.create({
    name: 'Ali',
    email: 'ali@b-ledger.pk',
    phone: '+923001234567',
    password: 'password1',
    role: role._id,
    mustChangePassword: true
  });
  const token = user.getSignedJwtToken((await createSession(user._id, {}))._id);
  return { user, token };
};

test('a temporary password can only read me, change it, or sign out', async () => {
  const { token } = await setup();
  for (const [method, url] of [
    ['GET', '/api/v1/auth/me'],
    ['PUT', '/api/v1/auth/updatepassword'],
    ['GET', '/api/v1/auth/logout']
  ]) {
    assert.equal(await runProtect(token, method, url), undefined, `${method} ${url}`);
  }
  const refused = await runProtect(token, 'GET', '/api/v1/orders?page=1');
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.message, 'Change your password first.');
  // The same path with another method is not on the list.
  assert.equal((await runProtect(token, 'POST', '/api/v1/auth/me')).statusCode, 403);
});

test('the live connection refuses a temporary password too', async () => {
  const { token } = await setup();
  await assert.rejects(authenticateSocketToken(token), /Change your password/);
});

test('once the password is changed everything works again', async () => {
  const { user, token } = await setup();
  await User.updateOne({ _id: user._id }, { $set: { mustChangePassword: false } });
  assert.equal(await runProtect(token, 'GET', '/api/v1/orders'), undefined);
});
