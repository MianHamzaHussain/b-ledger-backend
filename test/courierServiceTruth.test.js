import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeParty,
  runHandler,
  userId
} from './helpers/db.js';
import Party from '../models/Party.js';
import CourierReceipt from '../models/CourierReceipt.js';
import { setCourierService } from '../controllers/partyController.js';
import { saveConnection } from '../controllers/courierConnectionController.js';
import { listCouriers } from '../controllers/courierController.js';
import { getCourierWallet } from '../controllers/financeController.js';
import { courierWalletFor } from '../utils/moneyAccounts.js';
import { courierConnectionSchema, courierServiceSchema } from '../schemas/parties.js';
import { PARTY_TYPES } from '../utils/constants.js';

/** What a courier is — PostEx, TCS or another — is one answer, kept by the person and not undone by a connection. */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };
const connectAs = (courier, provider) =>
  runHandler(saveConnection, {
    user: admin,
    resource: courier,
    body: courierConnectionSchema.parse({
      provider,
      token: 'pk_secret_key_123',
      pickupAddressCode: '001'
    })
  });

test('a courier set as another courier can not be connected to PostEx or TCS', async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, {
    name: 'Sky Net',
    courierService: 'other'
  });
  await assert.rejects(connectAs(courier, 'postex'), /set as another courier/);
  const after = await Party.findById(courier._id).select('+integration.tokenEnc');
  assert.equal(after.integration?.provider, undefined, 'nothing was saved');
});

test('a courier set as TCS is not connected as PostEx', async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, {
    name: 'Fast One',
    courierService: 'tcs'
  });
  await assert.rejects(connectAs(courier, 'postex'), /set as TCS/);
});

test('the courier list says whose paper each courier uses and whether it was chosen or guessed', async () => {
  const biz = await makeBusiness();
  await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Sky Net', courierService: 'other' });
  await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'TCS Lahore' });
  const { body } = await runHandler(listCouriers, {
    user: admin,
    query: { business: String(biz._id) }
  });
  const by = Object.fromEntries(body.data.map(c => [c.name, c]));
  assert.deepEqual(
    [by['Sky Net'].courierService, by['Sky Net'].courierServiceChosen],
    ['other', true]
  );
  assert.deepEqual(
    [by['TCS Lahore'].courierService, by['TCS Lahore'].courierServiceChosen],
    ['tcs', false]
  );
});

test('the service stays once its wallet holds a receipt or statement, and the same answer is fine', async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, {
    name: 'Courier A',
    courierService: 'postex'
  });
  await CourierReceipt.collection.insertOne({
    business: biz._id,
    courier: courier._id,
    cprNumber: 'CPR-1',
    createdBy: userId
  });
  const change = courierService =>
    runHandler(setCourierService, {
      user: admin,
      resource: courier,
      body: courierServiceSchema.parse({ courierService })
    });
  await assert.rejects(change('tcs'), /already holds a PostEx receipt/);
  assert.equal((await Party.findById(courier._id)).courierService, 'postex');
  const same = await change('postex');
  assert.equal(same.status, 200);
});

test('the wallet page reads the courier’s saved answer, so a hand-tracked courier is not asked again', async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, {
    name: 'Sky Net',
    courierService: 'other'
  });
  const wallet = await courierWalletFor(biz._id, courier, userId);
  const { body } = await runHandler(getCourierWallet, {
    user: admin,
    query: { business: String(biz._id), account: String(wallet._id) }
  });
  assert.equal(body.data.provider, 'other');
  const unsaid = await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Leopards' });
  const w2 = await courierWalletFor(biz._id, unsaid, userId);
  const again = await runHandler(getCourierWallet, {
    user: admin,
    query: { business: String(biz._id), account: String(w2._id) }
  });
  assert.equal(again.body.data.provider, null, 'nobody has said: still asked');
});
