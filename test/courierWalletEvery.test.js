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
import Account from '../models/Account.js';
import Party from '../models/Party.js';
import { createParty, deleteParty, setCourierService } from '../controllers/partyController.js';
import { courierWalletFor, ensureCourierWallets } from '../utils/moneyAccounts.js';
import { courierServiceOf } from '../utils/couriers/service.js';
import { moneySummary } from '../utils/cashbook.js';
import { postEntry } from '../utils/ledger.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { courierServiceSchema } from '../schemas/parties.js';
import { PARTY_TYPES } from '../utils/constants.js';

/**
 * Every courier has a wallet — connected or tracked by hand — so receipts, courier invoices and Move money work the
 * same either way; and money a courier holds is never counted as the shop's own wallet money.
 */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };
const walletOf = (business, courier) => Account.findOne({ business, courier: courier._id });

test('adding a courier by hand makes its wallet in the same request', async () => {
  const biz = await makeBusiness();
  const { status, body } = await runHandler(createParty, {
    user: admin,
    body: { business: biz._id, name: 'Sky Net', type: PARTY_TYPES.COURIER, courierService: 'other' }
  });
  assert.equal(status, 201);
  assert.equal(body.data.courierService, 'other');
  const wallet = await walletOf(biz._id, body.data);
  assert.ok(wallet, 'the wallet exists');
  assert.equal(wallet.heldByCourier, true);
});

test('a party that is not a courier gets no wallet and no courier service', async () => {
  const biz = await makeBusiness();
  const { body } = await runHandler(createParty, {
    user: admin,
    body: {
      business: biz._id,
      name: 'Cloth Mart',
      type: PARTY_TYPES.SUPPLIER,
      courierService: 'tcs'
    }
  });
  assert.equal(body.data.courierService, undefined);
  assert.equal(await Account.countDocuments({ business: biz._id, courier: { $exists: true } }), 0);
});

test('ensureCourierWallets makes one for a courier that has none, and only once', async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Old Courier' });
  assert.equal(await walletOf(biz._id, courier), null);
  assert.equal(await ensureCourierWallets(), 1);
  assert.ok(await walletOf(biz._id, courier));
  assert.equal(await ensureCourierWallets(), 0, 'a second run makes none');
});

test('a courier with a wallet that has records can not be deleted; an empty one is removed with its wallet', async () => {
  const biz = await makeBusiness();
  const empty = await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Empty' });
  await courierWalletFor(biz._id, empty, userId);
  const gone = await runHandler(deleteParty, { user: admin, resource: empty });
  assert.equal(gone.status, 200);
  assert.equal(await Party.countDocuments({ _id: empty._id }), 0);
  assert.equal(await walletOf(biz._id, empty), null);

  const used = await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Used' });
  const wallet = await courierWalletFor(biz._id, used, userId);
  const cash = await accountByCode(biz._id, CODES.CASH);
  // Money moved out of the wallet names no party — the guard has to look at the wallet itself.
  await postEntry({
    business: biz._id,
    date: new Date(),
    memo: 'Move money',
    source: { kind: 'transfer' },
    lines: [
      { account: cash._id, debitPaisa: 5000 },
      { account: wallet._id, creditPaisa: 5000 }
    ],
    userId
  });
  await assert.rejects(
    runHandler(deleteParty, { user: admin, resource: used }),
    /Its wallet has records/
  );
  assert.equal(await Party.countDocuments({ _id: used._id }), 1);
  assert.ok(await walletOf(biz._id, used), 'nothing was removed');
});

test("money a courier holds is shown apart, never counted as the shop's own wallet", async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Post X' });
  const wallet = await courierWalletFor(biz._id, courier, userId);
  const cash = await accountByCode(biz._id, CODES.CASH);
  await postEntry({
    business: biz._id,
    date: new Date(),
    memo: 'PostEx paid out',
    source: { kind: 'manual' },
    lines: [
      { account: wallet._id, debitPaisa: 950000 },
      { account: cash._id, creditPaisa: 950000 }
    ],
    userId
  });
  const s = await moneySummary(biz._id, admin);
  assert.equal(s.courierHeldPaisa, 950000);
  assert.equal(s.walletPaisa, 0, 'not in the wallets');
  assert.equal(s.cashPaisa, -950000);
  assert.equal(s.bankPaisa, 0);
});

test('the service is told from the choice, then the connection, then the name', () => {
  assert.equal(courierServiceOf({ name: 'Post X' }), 'postex');
  assert.equal(courierServiceOf({ name: 'PostEx' }), 'postex');
  assert.equal(courierServiceOf({ name: 'Post-Ex Lahore' }), 'postex');
  assert.equal(courierServiceOf({ name: 'TCS Faisalabad' }), 'tcs');
  assert.equal(courierServiceOf({ name: 'Sky Net' }), null);
  // What was chosen wins over the name, and a connection wins over the name.
  assert.equal(courierServiceOf({ name: 'Post X', courierService: 'other' }), 'other');
  assert.equal(courierServiceOf({ name: 'Anything', integration: { provider: 'tcs' } }), 'tcs');
  assert.equal(courierServiceOf(null), null);
});

test('a courier can be told its service; a supplier or a connected courier can not', async () => {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, PARTY_TYPES.COURIER, { name: 'Sky Net' });
  const { body } = await runHandler(setCourierService, {
    user: admin,
    resource: courier,
    body: courierServiceSchema.parse({ courierService: 'postex' })
  });
  assert.equal(body.data.courierService, 'postex');

  const supplier = await makeParty(biz._id, PARTY_TYPES.SUPPLIER);
  await assert.rejects(
    runHandler(setCourierService, {
      user: admin,
      resource: supplier,
      body: { courierService: 'tcs' }
    }),
    /Only a courier has a service/
  );
  const connected = await makeParty(biz._id, PARTY_TYPES.COURIER, {
    name: 'Linked',
    integration: { provider: 'tcs', hasToken: true }
  });
  await assert.rejects(
    runHandler(setCourierService, {
      user: admin,
      resource: connected,
      body: { courierService: 'postex' }
    }),
    /so that is its service/
  );
  assert.equal(courierServiceSchema.safeParse({ courierService: 'dhl' }).success, false);
});

import { createCourier } from '../utils/couriers/setup.js';

test('a courier added "tracked by hand" from the Integrations page keeps its service and gets a wallet', async () => {
  const biz = await makeBusiness();
  const out = await createCourier({
    business: biz._id,
    body: { name: 'Post X', courierService: 'postex' },
    user: admin
  });
  assert.equal(out.walletMade, true);
  assert.equal(out.party.courierService, 'postex');
  assert.ok(await walletOf(biz._id, out.party));
});
