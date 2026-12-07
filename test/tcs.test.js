import { test, before, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';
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
import Account from '../models/Account.js';
import Notification from '../models/Notification.js';
import { saveConnection, getConnection } from '../controllers/courierConnectionController.js';
import { courierConnectionSchema } from '../schemas/parties.js';
import { adapterFor, courierDeps, PROVIDER_FORMS } from '../utils/couriers/index.js';
import {
  createTcs,
  clearTcsSessions,
  normalizeTracking,
  trackingTime
} from '../utils/couriers/tcs.js';
import { CourierError } from '../utils/couriers/courierError.js';
import { phaseOf, PHASES } from '../utils/couriers/statusWords.js';
import { warnTcsExpiry, accountKeyOf } from '../utils/couriers/tcsConnection.js';
import { createCourier } from '../utils/couriers/setup.js';
import { encryptSecret } from '../utils/secretBox.js';

/**
 * TCS, from what the live service and its test service really answered (the saved, scrubbed replies in test/fixtures/tcs):
 * the stage of a parcel from its delivery codes, the charge TCS has billed, booking that only counts with a 12-digit number,
 * a token that stops working, and the rules about the test service and a TCS account shared by several businesses. A fake
 * TCS stands in for the network, so nothing here can reach the real service or book a real parcel.
 */
before(connect);
after(disconnect);
beforeEach(clearTcsSessions);
afterEach(async () => {
  courierDeps.fetchImpl = (...a) => fetch(...a);
  await clear();
});

process.env.COURIER_SECRET_KEY = crypto.randomBytes(32).toString('hex');
const admin = { id: userId, role: { fullAccess: true } };

const fixture = name =>
  JSON.parse(fs.readFileSync(new URL(`./fixtures/tcs/${name}.json`, import.meta.url), 'utf8'));
const jwt = exp =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`;
const EXP = Math.floor(Date.now() / 1000) + 3 * 365 * 24 * 3600;
const CREDS = { bearer: jwt(EXP), username: 'shopuser', password: 'P@ss-word-1' };
const token = JSON.stringify(CREDS);
const ACCOUNT = 'TEST00001';

const reply = (body, status = 200, type = 'application/json') =>
  new Response(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': type }
  });

// A pickup point in Karachi with an 11-digit phone, so a booking can be made (the saved reply scrubs the phone).
const PICKUP = {
  costcentercode: '00090',
  costcentercity: 'KARACHI',
  costcentername: 'Shop Karachi',
  phoneno: '03001234567',
  pickupaddress: 'Shop 1, Saddar, Karachi'
};

/** A fake TCS. `tracks` / `pays` map a consignment number to a saved reply. */
const fakeTcs = ({
  tracks = {},
  pays = {},
  book = fixture('book-ok'),
  cancel = fixture('cancel-ok'),
  authStatus = 200,
  trackStatus = 200,
  costCenters = [PICKUP]
} = {}) => {
  const calls = [];
  courierDeps.fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      auth: init.headers?.Authorization,
      body: init.body ? JSON.parse(init.body) : undefined
    });
    if (u.pathname === '/ecom/api/authentication/token') {
      if (authStatus !== 200) return reply({ message: 'Invalid Bearer token' }, authStatus);
      return reply({
        accesstoken: `access-${calls.length}`,
        expiry: new Date(Date.now() + 3600_000).toISOString(),
        message: 'success'
      });
    }
    if (u.pathname === '/ecom/api/setup/citylistbycountry') return reply(fixture('cities'));
    if (u.pathname === '/ecom/api/inquiry/costcenterinquiry') {
      return reply({ detail: costCenters, message: 'success' });
    }
    if (u.pathname === '/ecom/api/booking/create') return reply(book);
    if (u.pathname === '/ecom/api/booking/cancel') return reply(cancel);
    if (u.pathname === '/tracking/api/Tracking/GetDynamicTrackDetail') {
      if (trackStatus !== 200) return reply({ message: 'Invalid Bearer token' }, trackStatus);
      return reply(tracks[u.searchParams.get('consignee')] ?? { message: 'No record' });
    }
    if (u.pathname === '/ecom/api/Payment/status') {
      return reply(pays[u.searchParams.get('cnno')] ?? { detail: null, message: 'Invalid CN' });
    }
    if (u.pathname === '/ecom/api/print/label') {
      const doc = await PDFDocument.create();
      doc.addPage();
      return reply(Buffer.from(await doc.save()), 200, 'application/pdf');
    }
    return reply({ message: 'unexpected' }, 404);
  };
  return calls;
};

const tcs = (extra = {}) =>
  createTcs({ token, account: ACCOUNT, fetchImpl: courierDeps.fetchImpl, ...extra });

// ── stages, from the codes ────────────────────────────────────────────────────────────────────────

const phase = name => phaseOf(normalizeTracking(fixture(name), '1'), 'tcs');

test('a parcel’s stage comes from TCS’s delivery codes, then its scan words', () => {
  assert.equal(phase('track-delivered'), PHASES.DELIVERED);
  assert.equal(phase('track-returned'), PHASES.RETURNED);
  assert.equal(phase('track-bad-address'), PHASES.ATTEMPT_FAILED);
  assert.equal(
    phase('track-in-transit'),
    PHASES.AT_WAREHOUSE,
    'nothing attempted: the newest scan "Arrived at TCS Facility"'
  );
});

test('returning is sticky: later "Out For Delivery" scans do not undo RO', () => {
  const json = fixture('track-returning');
  const record = normalizeTracking(json, '1');
  assert.equal(phaseOf(record, 'tcs'), PHASES.RETURNING);
  const flipped = {
    ...record,
    history: [
      ...record.history,
      { code: '', message: 'Out For Delivery', at: '2026-12-03T10:00:00.000Z' }
    ]
  };
  assert.equal(phaseOf(flipped, 'tcs'), PHASES.RETURNING);
  assert.notEqual(record.status, 'Returned', 'returning is not the final outcome');
});

test('a refused parcel (RD) is a failed try, not "returning"; an unknown word is unknown, in TCS’s words', () => {
  const refused = normalizeTracking(fixture('track-refused'), '1');
  assert.equal(phaseOf(refused, 'tcs'), PHASES.ATTEMPT_FAILED);
  assert.match(refused.history.at(-1).message, /refused/i);
  const odd = {
    status: 'Shelved for audit',
    history: [{ code: '', message: 'Shelved for audit', at: null }]
  };
  assert.equal(phaseOf(odd, 'tcs'), PHASES.UNKNOWN);
});

test('only OK and RS end a parcel: the status words the confirm step reads', () => {
  assert.equal(normalizeTracking(fixture('track-delivered'), '1').status, 'Delivered');
  assert.equal(normalizeTracking(fixture('track-returned'), '1').status, 'Returned');
  assert.notEqual(normalizeTracking(fixture('track-returning'), '1').status, 'Returned');
});

// ── dates and privacy ─────────────────────────────────────────────────────────────────────────────

test('both of TCS’s date formats are read as Pakistan time; an unreadable date keeps the step', () => {
  assert.equal(trackingTime('Tuesday Dec 01, 2026 15:01'), '2026-12-01T10:01:00.000Z');
  assert.equal(trackingTime('Wednesday Dec 2, 2026 22:52'), '2026-12-02T17:52:00.000Z');
  assert.equal(trackingTime('someday'), null);
  const record = normalizeTracking(
    {
      shipmentinfo: [{}],
      deliveryinfo: [{ code: 'CN', status: 'Not home', datetime: 'whenever' }],
      checkpoints: []
    },
    '1'
  );
  assert.equal(record.history.length, 1);
  assert.equal(record.history[0].at, null);
});

test('nothing personal survives: no shipper or consignee details, signer, or TCS boilerplate', () => {
  for (const name of [
    'track-delivered',
    'track-returned',
    'track-returning',
    'track-refused',
    'track-bad-address'
  ]) {
    const text = JSON.stringify(normalizeTracking(fixture(name), '1'));
    assert.doesNotMatch(
      text,
      /recievedby|"shipper|"consignee|signed by|customerservices|customer services/i,
      name
    );
  }
});

// ── the charge ────────────────────────────────────────────────────────────────────────────────────

test('the billed charge is delivery + OSA + sales tax — never the fuel field', async () => {
  fakeTcs({
    pays: { 1: fixture('pay-delivered'), 2: fixture('pay-returned'), 3: fixture('pay-not-billed') }
  });
  const api = tcs();
  const delivered = await api.paymentStatus('1');
  assert.equal(delivered.chargePaisa, 18600 + 2990, '186 + 29.90');
  assert.notEqual(
    delivered.chargePaisa,
    18600 + 2990 + delivered.parts.fuel,
    'the fuel line is a breakdown, not an extra'
  );
  assert.ok(delivered.parts.fuel > 0);
  assert.equal((await api.paymentStatus('2')).chargePaisa, 37300 + 5980, '373 + 59.80');
  assert.deepEqual(await api.paymentStatus('3'), {
    billed: false,
    settled: false,
    settlementDate: null
  });
});

test('a paid parcel: gross COD, the tax kept, and the payout time read as Pakistan time', async () => {
  fakeTcs({ pays: { 1: fixture('pay-paid') } });
  const paid = await tcs().paymentStatus('1');
  assert.equal(paid.paid, true);
  assert.equal(paid.amountPaidPaisa, 1150000);
  assert.equal(paid.withholdingPaisa, 46000);
  assert.equal(paid.paymentDate, '2026-11-10T10:48:00.000Z');
});

test('tracking a delivered parcel pre-fills its charge (fee + tax) from what TCS has billed', async () => {
  fakeTcs({ tracks: { 1: fixture('track-delivered') }, pays: { 1: fixture('pay-delivered') } });
  const seen = await tcs().track('1');
  assert.equal(seen.status, 'Delivered');
  assert.equal(seen.fee, 186);
  assert.equal(seen.tax, 29.9);
  fakeTcs({ tracks: { 1: fixture('track-delivered') } });
  const unbilled = await tcs().track('1');
  assert.equal(unbilled.fee, 0, 'not billed yet: blank, as today');
});

// ── booking, cancel, label ────────────────────────────────────────────────────────────────────────

const PARCEL = {
  customerName: 'Hina Khan',
  customerPhone: '03001112222',
  deliveryAddress: 'House 4, Gulberg',
  cityName: 'Lahore',
  invoicePayment: 6000,
  orderDetail: 'Lawn suit (M) x1',
  orderRefNumber: '0812',
  items: 1,
  pickupAddressCode: '00090'
};

test('a booking needs a 12-digit consignment number: a FAILURE message on HTTP 200 is a refusal in words', async () => {
  fakeTcs({
    book: {
      consignmentNo: null,
      message: 'FAILURE: Given Origin is not matched with cost center origin'
    }
  });
  await assert.rejects(tcs().createOrder(PARCEL), err => {
    assert.ok(err instanceof CourierError);
    assert.match(err.message, /pickup point does not match your city/);
    return true;
  });
  fakeTcs({ book: { consignmentNo: null, message: 'Failure: Weight is required' } });
  await assert.rejects(tcs().createOrder(PARCEL), /TCS says: Weight is required/);
  fakeTcs({ book: { consignmentNo: '12345', message: 'SUCCESS' } });
  await assert.rejects(tcs().createOrder(PARCEL), CourierError, 'a short number is not a booking');
});

test('a booking carries both city codes, the unit of measure and our order number', async () => {
  const calls = fakeTcs();
  const out = await tcs().createOrder(PARCEL);
  assert.equal(out.trackingNumber, '173000200002');
  const body = calls.find(c => c.path === '/ecom/api/booking/create').body;
  assert.equal(body.shipperinfo.citycode, 'KHI');
  assert.equal(body.consigneeinfo.citycode, 'LHE');
  assert.equal(body.shipmentinfo.skus[0].uom, 'KG');
  assert.equal(body.shipmentinfo.referenceno, '0812');
  assert.equal(body.shipmentinfo.servicecode, 'O');
  assert.ok(body.accesstoken, 'the booking is signed');
});

test('the weight declared fits the service: Express 0.5 kg, Economy 1.5 kg (TCS refuses Economy under 1 kg, and whole numbers)', async () => {
  const calls = fakeTcs();
  await tcs().createOrder(PARCEL);
  await tcs({ service: 'D' }).createOrder(PARCEL);
  const [express, economy] = calls
    .filter(c => c.path === '/ecom/api/booking/create')
    .map(c => c.body);
  assert.equal(express.shipmentinfo.servicecode, 'O');
  assert.equal(express.shipmentinfo.weightinkg, 0.5);
  assert.equal(economy.shipmentinfo.servicecode, 'D');
  assert.equal(economy.shipmentinfo.weightinkg, 1.5);
  assert.equal(economy.shipmentinfo.skus[0].weight, 1.5);
  assert.ok(
    !Number.isInteger(economy.shipmentinfo.weightinkg),
    'TCS reads a whole number as "not a valid decimal"'
  );
});

test('only Express and Economy Express are offered and accepted (Overland is refused by TCS for this account)', () => {
  const choices = PROVIDER_FORMS.tcs.fields
    .find(f => f.name === 'serviceCode')
    .choices.map(c => c.value);
  assert.deepEqual(choices, ['O', 'D']);
  assert.equal(courierConnectionSchema.safeParse({ serviceCode: 'OLE' }).success, false);
  assert.equal(courierConnectionSchema.safeParse({ serviceCode: 'D' }).success, true);
});

test('a city TCS does not list is refused before booking, with near names', async () => {
  fakeTcs();
  await assert.rejects(
    tcs().createOrder({ ...PARCEL, cityName: 'Atlantis' }),
    /does not list "Atlantis"/
  );
});

test('cancel: SUCCESS and "No Record Founds" both end as cancelled; another failure is words', async () => {
  fakeTcs();
  await tcs().cancel('173000200002');
  fakeTcs({ cancel: fixture('cancel-again') });
  await tcs().cancel('173000200002');
  fakeTcs({ cancel: { message: 'Failure: Already collected' } });
  await assert.rejects(tcs().cancel('173000200002'), /Already collected/);
});

test('a label comes back as a PDF, with the connection’s label type', async () => {
  const calls = fakeTcs();
  const pdf = await tcs({ labelType: 3 }).airwayBill(['173000200002']);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.equal(calls.find(c => c.path === '/ecom/api/print/label').query.printtype, '3');
});

// ── sign-in ───────────────────────────────────────────────────────────────────────────────────────

test('two connections with different tokens never share an accesstoken; identical ones do', async () => {
  const calls = fakeTcs();
  const signIns = () => calls.filter(c => c.path === '/ecom/api/authentication/token').length;
  await tcs().addresses();
  await tcs().addresses();
  assert.equal(signIns(), 1, 'the same TCS account signs in once');
  await createTcs({
    token: JSON.stringify({ ...CREDS, bearer: jwt(EXP + 1) }),
    account: ACCOUNT,
    fetchImpl: courierDeps.fetchImpl
  }).addresses();
  assert.equal(signIns(), 2, 'a different token is a different sign-in');
});

test('bearer-only calls (tracking, payment status) do not sign in; no secret is in a message', async () => {
  const calls = fakeTcs({ tracks: { 1: fixture('track-in-transit') } });
  await tcs().track('1');
  assert.equal(calls.filter(c => c.path === '/ecom/api/authentication/token').length, 0);
  assert.match(calls[0].auth, /^Bearer /);
  fakeTcs({ authStatus: 401 });
  await assert.rejects(tcs().addresses(), err => {
    assert.doesNotMatch(
      err.message,
      new RegExp(`${CREDS.password}|${CREDS.username}|${CREDS.bearer}`)
    );
    return true;
  });
});

// ── the connection ────────────────────────────────────────────────────────────────────────────────

async function connected(extra = {}, name = 'TCS') {
  const biz = await makeBusiness({
    name: `Biz ${Math.random().toString(36).slice(2, 7)}`,
    ...extra
  });
  const party = await makeParty(biz._id, 'courier', { name });
  await Party.updateOne(
    { _id: party._id },
    {
      $set: {
        'integration.provider': 'tcs',
        'integration.tokenEnc': encryptSecret(token),
        'integration.hasToken': true,
        'integration.isEnabled': true,
        'integration.accountNumber': ACCOUNT,
        'integration.accountKey': accountKeyOf(ACCOUNT, 'live'),
        'integration.pickupAddressCode': '00090'
      }
    }
  );
  return { biz, party: await Party.findById(party._id) };
}

test('saving a token tests it first: a wrong one saves nothing, a right one reads its expiry, and clears a refusal', async () => {
  const { party } = await connected();
  await Party.updateOne({ _id: party._id }, { $set: { 'integration.needsReconnect': true } });
  fakeTcs({ authStatus: 401 });
  await assert.rejects(
    runHandler(saveConnection, {
      resource: party,
      user: admin,
      body: courierConnectionSchema.parse({ credentials: { ...CREDS, bearer: jwt(EXP + 5) } })
    }),
    /no longer works|TCS did not accept/
  );
  assert.equal(
    (await Party.findById(party._id)).integration.needsReconnect,
    true,
    'nothing was saved'
  );

  fakeTcs();
  const out = await runHandler(saveConnection, {
    resource: await Party.findById(party._id),
    user: admin,
    body: courierConnectionSchema.parse({ credentials: { ...CREDS, bearer: jwt(EXP + 5) } })
  });
  assert.equal(out.body.data.needsReconnect, false);
  assert.equal(new Date(out.body.data.tokenExpiresAt).getTime(), (EXP + 5) * 1000);
  const shown = await runHandler(getConnection, { resource: await Party.findById(party._id) });
  assert.doesNotMatch(
    JSON.stringify(shown.body),
    /shopuser|P@ss|eyJ|bearer/i,
    'the token never comes back'
  );
});

test('the TCS test service is refused on a business marked as real data', async () => {
  const { party } = await connected({ isProtected: true });
  fakeTcs();
  await assert.rejects(
    runHandler(saveConnection, {
      resource: party,
      user: admin,
      body: courierConnectionSchema.parse({ environment: 'test' })
    }),
    /test service only on a test business/
  );
  const biz = await makeBusiness({ name: 'Real one', isProtected: true });
  await assert.rejects(
    createCourier({
      business: biz._id,
      user: admin,
      body: {
        name: 'TCS',
        provider: 'tcs',
        credentials: CREDS,
        accountNumber: ACCOUNT,
        environment: 'test'
      }
    }),
    /test service only on a test business/
  );
  assert.equal(await Party.countDocuments({ business: biz._id }), 0, 'nothing was made');
});

test('a token TCS stops accepting stops the connection: one bell per business, shared accounts too, no more calls', async () => {
  const a = await connected();
  const b = await connected();
  const calls = fakeTcs({ trackStatus: 401 });
  const { api } = await adapterFor(a.party._id);
  await assert.rejects(api.track('1'), err => err.unauthorized === true);
  assert.equal((await Party.findById(a.party._id)).integration.needsReconnect, true);
  assert.equal(
    (await Party.findById(b.party._id)).integration.needsReconnect,
    true,
    'the other business on the same TCS account is marked too'
  );
  assert.equal(await Notification.countDocuments({ title: /TCS needs to be connected again/ }), 2);

  const before = calls.length;
  await assert.rejects(adapterFor(a.party._id), /token no longer works/);
  assert.equal(calls.length, before, 'nothing more is sent to TCS');
  await assert.rejects(api.track('1'), CourierError);
  assert.equal(
    await Notification.countDocuments({ title: /TCS needs to be connected again/ }),
    2,
    'no second bell'
  );
});

test('the token’s end: a reminder from 30 days before, once a week', async () => {
  const { party } = await connected();
  const soon = new Date(Date.now() + 10 * 24 * 3600_000);
  await Party.updateOne({ _id: party._id }, { $set: { 'integration.tokenExpiresAt': soon } });
  assert.equal(await warnTcsExpiry(), 1);
  assert.equal(await warnTcsExpiry(), 0, 'not again the same week');
  assert.equal(await Notification.countDocuments({ title: /ends soon/ }), 1);
  assert.equal(
    await warnTcsExpiry(new Date(Date.now() + 8 * 24 * 3600_000)),
    1,
    'a week later it rings again'
  );
  await Party.updateOne(
    { _id: party._id },
    {
      $set: { 'integration.tokenExpiresAt': new Date(Date.now() - 1000) },
      $unset: { 'integration.expiryAlertedAt': 1 }
    }
  );
  assert.equal(await warnTcsExpiry(), 1);
  assert.equal(await Notification.countDocuments({ title: /has expired/ }), 1);
});

test('adding a TCS courier in one step: its facts are saved and the sign-in form asks for plain things', async () => {
  const biz = await makeBusiness({ name: 'A test shop' });
  fakeTcs();
  const out = await createCourier({
    business: biz._id,
    user: admin,
    body: {
      name: 'TCS',
      provider: 'tcs',
      credentials: CREDS,
      accountNumber: ACCOUNT,
      environment: 'live',
      serviceCode: 'D',
      labelType: 3
    }
  });
  const link = (await Party.findById(out.party._id)).integration;
  assert.equal(link.environment, 'live');
  assert.equal(link.serviceCode, 'D');
  assert.equal(link.labelType, 3);
  assert.equal(link.accountKey, accountKeyOf(ACCOUNT, 'live'));
  assert.equal(link.tokenExpiresAt.getTime(), EXP * 1000);
  assert.equal(link.pickupAddressCode, '00090', 'the only pickup point is chosen');
  assert.equal(link.autoConfirm, false, 'automatic delivered/returned stays off for TCS');
  const wallet = await Account.findOne({ business: biz._id, courier: out.party._id });
  assert.ok(wallet?.heldByCourier, 'TCS gets its own wallet when connected, like PostEx');

  const names = PROVIDER_FORMS.tcs.fields.map(f => f.label).join(' ');
  assert.doesNotMatch(names, /bearer|jwt|accesstoken|cost center|endpoint/i);
  assert.ok(PROVIDER_FORMS.tcs.fields.find(f => f.name === 'environment').choices.length === 2);
});

test('W5 a TCS courier that fails its test leaves no party and no wallet', async () => {
  const biz = await makeBusiness({ name: 'A failing shop' });
  fakeTcs({ authStatus: 401 });
  await assert.rejects(
    createCourier({
      business: biz._id,
      user: admin,
      body: {
        name: 'TCS',
        provider: 'tcs',
        credentials: CREDS,
        accountNumber: ACCOUNT,
        environment: 'live'
      }
    })
  );
  assert.equal(await Party.countDocuments({ business: biz._id }), 0);
  assert.equal(await Account.countDocuments({ business: biz._id, courier: { $exists: true } }), 0);
});

test('W6 two businesses on one TCS account each get their own wallet, in their own business', async () => {
  fakeTcs();
  const add = async name => {
    const biz = await makeBusiness({ name });
    const out = await createCourier({
      business: biz._id,
      user: admin,
      body: {
        name: 'TCS',
        provider: 'tcs',
        credentials: CREDS,
        accountNumber: ACCOUNT,
        environment: 'live'
      }
    });
    return { biz, party: out.party };
  };
  const one = await add('Shared one');
  const two = await add('Shared two');
  await Account.deleteMany({ courier: two.party._id });
  await runHandler(saveConnection, {
    resource: await Party.findById(one.party._id),
    user: admin,
    body: courierConnectionSchema.parse({
      credentials: CREDS,
      alsoUpdate: [String(two.party._id)]
    })
  });
  for (const { biz, party } of [one, two]) {
    const wallets = await Account.find({ business: biz._id, courier: { $exists: true } });
    assert.equal(wallets.length, 1);
    assert.equal(String(wallets[0].courier), String(party._id));
  }
});
