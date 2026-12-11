import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  makeParty,
  runHandler
} from './helpers/db.js';
import { getGettingStarted } from '../controllers/businessController.js';
import {
  recordPartyTransaction,
  recordPartyOpeningBalance
} from '../controllers/partyController.js';
import { partyTransactionSchema, partyOpeningSchema } from '../schemas/parties.js';

/**
 * The getting-started checklist ticks itself off from real data, so a new
 * business sees what's left without anyone marking steps done by hand.
 */

before(connect);
after(disconnect);
afterEach(clear);

const steps = async biz => (await runHandler(getGettingStarted, { resource: biz })).body.data;

test('a fresh business has only itself', async () => {
  const biz = await makeBusiness();
  const s = await steps(biz);
  assert.equal(s.business, true);
  for (const key of [
    'moneyAccounts',
    'capital',
    'khataPeople',
    'opening',
    'khataEntry',
    'products',
    'production',
    'order',
    'delivered',
    'courierInvoice'
  ]) {
    assert.equal(s[key], false, key);
  }
});

test('steps tick as the data appears', async () => {
  const biz = await makeBusiness();
  await makeProduct(biz._id);
  const supplier = await makeParty(biz._id, 'supplier');
  let s = await steps(biz);
  assert.equal(s.products, true);
  assert.equal(s.khataPeople, true);
  assert.equal(s.khataEntry, false, 'a person alone is not an entry');

  await runHandler(recordPartyTransaction, {
    resource: supplier,
    body: partyTransactionSchema.parse({ direction: 'gave', amount: 500 })
  });
  s = await steps(biz);
  assert.equal(s.khataEntry, true);
  assert.equal(s.opening, false);

  await runHandler(recordPartyOpeningBalance, {
    resource: supplier,
    body: partyOpeningSchema.parse({ owesUs: false, amount: 1000 })
  });
  assert.equal((await steps(biz)).opening, true);
});

// ---- The raw materials step: before the article, but never nagging a shop that buys ready goods ----
import Material from '../models/Material.js';
import { userId } from './helpers/db.js';

test('the raw materials step is open for a new business, ticked by a material, and ticked by an article', async () => {
  const fresh = await makeBusiness({ name: 'Fresh Biz' });
  assert.equal((await steps(fresh)).materials, false);

  await Material.create({ business: fresh._id, name: 'Cotton', unit: 'metre', createdBy: userId });
  const afterMaterial = await steps(fresh);
  assert.equal(afterMaterial.materials, true);
  assert.equal(afterMaterial.products, false, 'a material is not an article');

  // A shop that buys ready-made goods never adds a material: an article already past it ticks it too.
  const ready = await makeBusiness({ name: 'Ready Goods Biz' });
  await makeProduct(ready._id);
  const s = await steps(ready);
  assert.equal(s.products, true);
  assert.equal(s.materials, true);
});
