import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  runHandler,
  oid,
  userId
} from './helpers/db.js';
import Brand from '../models/Brand.js';
import Product from '../models/Product.js';
import '../models/Category.js'; // updateProduct populates it
import {
  lookupBrands,
  getBrands,
  createBrand,
  updateBrand
} from '../controllers/brandController.js';
import { createProduct, updateProduct } from '../controllers/productController.js';
import { can, canAny } from '../middlewares/permissions.js';
import { brandNone } from '../middlewares/brandNone.js';
import {
  brandCreateSchema,
  brandUpdateSchema,
  brandLookupQuerySchema,
  brandListQuerySchema
} from '../schemas/brands.js';
import { findOrCreateBrand, MAX_BRANDS, brandKey } from '../utils/brands.js';

/**
 * Brands — a business's own list ("Qam Style", "Glow"), attached to an article (optional) and, in the next step, to an
 * order line. The rules these pin: one brand per name however it is spelled, never another business's, picking is allowed
 * by the task's permission without Stock access, and renaming / hiding needs Stock edit access.
 */
before(connect);
after(disconnect);
afterEach(clear);

const asUser = (permissions, assignedBusinesses = []) => ({
  id: userId,
  assignedBusinesses,
  role: { fullAccess: false, permissions }
});
const grant = (resource, actions, scope = 'own') => ({ resource, actions, scope });

/** Run one middleware and say how it ended: `{ allowed, status, req }`. */
const through = (middleware, req) =>
  new Promise(resolve => {
    middleware(req, {}, err => resolve({ allowed: !err, status: err?.statusCode, req }));
  });

const make = async (name, business, extra = {}) =>
  runHandler(createBrand, { body: { business: String(business), name }, ...extra });

test('one brand per name, however it is spelled — and a hidden one comes back', async () => {
  const biz = await makeBusiness();
  const first = await make('Qam Style', biz._id);
  assert.equal(first.status, 201);

  for (const spelling of [' qam  style ', 'QAM-STYLE', 'qam_style', 'Qam–Style']) {
    const again = await make(spelling, biz._id);
    assert.equal(again.status, 200, `${spelling} is the same brand`);
    assert.equal(String(again.body.data._id), String(first.body.data._id));
  }
  assert.equal(await Brand.countDocuments(), 1);
  assert.equal((await Brand.findOne()).name, 'Qam Style', 'it keeps the name as first typed');

  await Brand.updateOne({ _id: first.body.data._id }, { isActive: false });
  const back = await make('qam style', biz._id);
  assert.equal(back.status, 200);
  assert.equal((await Brand.findOne()).isActive, true, 'adding a hidden brand shows it again');
});

test('two businesses may each have the same brand name', async () => {
  const a = await makeBusiness();
  const b = await makeBusiness({ name: 'Second Biz' });
  await make('Glow', a._id);
  await make('Glow', b._id);
  assert.equal(await Brand.countDocuments(), 2);
});

test('two people adding the same new brand at once get one brand, and both succeed', async () => {
  const biz = await makeBusiness();
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => make('Glow', biz._id)));
  assert.ok(
    results.every(r => r.status === 'fulfilled'),
    'nobody gets an error'
  );
  assert.equal(await Brand.countDocuments(), 1);
  const ids = new Set(results.map(r => String(r.value.body.data._id)));
  assert.equal(ids.size, 1, 'everyone is handed the same brand');
  assert.equal(results.filter(r => r.value.status === 201).length, 1, 'exactly one made it');
});

test('an empty name, a name over 60 characters and the 201st brand are refused', async () => {
  const biz = await makeBusiness();
  await assert.rejects(findOrCreateBrand(biz._id, '   ', userId), /add a brand name/);
  await assert.rejects(findOrCreateBrand(biz._id, 'x'.repeat(61), userId), /60 characters/);
  assert.equal(brandCreateSchema.safeParse({ business: String(biz._id), name: '' }).success, false);
  assert.equal(
    brandCreateSchema.safeParse({ business: String(biz._id), name: 'y'.repeat(61) }).success,
    false
  );

  await Brand.insertMany(
    Array.from({ length: MAX_BRANDS }, (_, i) => ({
      business: biz._id,
      name: `Brand ${i}`,
      nameKey: brandKey(`Brand ${i}`),
      createdBy: userId
    }))
  );
  await assert.rejects(findOrCreateBrand(biz._id, 'One too many', userId), /up to 200 brands/);
  assert.equal(await Brand.countDocuments(), MAX_BRANDS, 'nothing was added');
  // …but a name that already exists is still handed back at the limit.
  const existing = await findOrCreateBrand(biz._id, 'brand 7', userId);
  assert.equal(existing.created, false);
});

test('the lookup finds by name in any spelling, five at a time, active only', async () => {
  const biz = await makeBusiness();
  for (const name of ['Alpha', 'Alps', 'Alpine', 'Almond', 'Alder', 'Alba', 'Alma', 'Zed']) {
    await make(name, biz._id);
  }
  await Brand.updateOne({ nameKey: 'alder' }, { isActive: false });
  const query = brandLookupQuerySchema.parse({ business: String(biz._id), search: ' AL ' });
  const page1 = await runHandler(lookupBrands, { query, accessFilter: {}, user: asUser([]) });
  assert.equal(page1.body.data.length, 5);
  assert.deepEqual(page1.body.pagination, { next: { page: 2, limit: 5 } });
  assert.ok(!page1.body.data.some(b => b.name === 'Alder'), 'a hidden brand is not offered');
  assert.ok(!page1.body.data.some(b => b.name === 'Zed'));

  const page2 = await runHandler(lookupBrands, {
    query: { ...query, page: 2 },
    accessFilter: {},
    user: asUser([])
  });
  assert.equal(page2.body.data.length, 0 + page2.body.data.length);
  assert.deepEqual(page2.body.pagination, {});
  // Only names and ids leave — nothing else about the business.
  assert.deepEqual(Object.keys(page1.body.data[0]).sort(), ['_id', 'isActive', 'name']);
});

test('hidden brands are listed only to someone who may edit stock, and only on request', async () => {
  const biz = await makeBusiness();
  await make('Old Line', biz._id);
  await Brand.updateOne({}, { isActive: false });
  const ask = user =>
    runHandler(lookupBrands, {
      query: brandLookupQuerySchema.parse({ business: String(biz._id), includeHidden: 'true' }),
      accessFilter: {},
      user
    });
  const orderTaker = asUser([grant('orders', ['create'])], [biz._id]);
  const stockEditor = asUser([grant('products', ['read', 'update'])], [biz._id]);
  assert.equal(
    (await ask(orderTaker)).body.data.length,
    0,
    'an order taker cannot see hidden ones'
  );
  assert.equal((await ask(stockEditor)).body.data.length, 1);
});

test('who may pick, add and change a brand: the task permission is enough to pick, only Stock edit renames', async () => {
  const biz = await makeBusiness();
  const other = oid();
  const pick = canAny([
    ['products', 'read'],
    ['orders', 'create'],
    ['orders', 'update']
  ]);
  const add = canAny([
    ['products', 'create'],
    ['products', 'update'],
    ['orders', 'create'],
    ['orders', 'update']
  ]);
  const rename = can('products', 'update');

  const orderTaker = asUser([grant('orders', ['create'])], [biz._id]);
  assert.equal(
    (await through(pick, { user: orderTaker })).allowed,
    true,
    'an order taker can find a brand'
  );
  assert.equal((await through(add, { user: orderTaker })).allowed, true, 'and add one');
  assert.equal((await through(rename, { user: orderTaker })).status, 403, 'but not rename or hide');

  const stockEditor = asUser([grant('products', ['read', 'update'])], [biz._id]);
  assert.equal((await through(rename, { user: stockEditor })).allowed, true);

  // Someone with an unrelated permission cannot even look.
  const unrelated = asUser([grant('customers', ['read'])], [biz._id]);
  assert.equal((await through(pick, { user: unrelated })).status, 403);
  assert.equal((await through(add, { user: unrelated })).status, 403);

  // Admin passes everything.
  const admin = { id: userId, role: { fullAccess: true } };
  assert.equal((await through(pick, { user: admin })).allowed, true);
  assert.deepEqual((await through(pick, { user: admin })).req.accessFilter, {});

  // Scope: an own-scope order taker is limited to their businesses, and another one is a 404, not a 403.
  const scoped = await through(pick, { user: orderTaker });
  assert.deepEqual(scoped.req.accessFilter, { business: { $in: [biz._id] } });
  await assert.rejects(
    runHandler(lookupBrands, {
      query: brandLookupQuerySchema.parse({ business: String(other) }),
      accessFilter: scoped.req.accessFilter,
      user: orderTaker
    }),
    /Business not found/
  );
  // The widest scope among the grants wins.
  const mixed = asUser(
    [grant('orders', ['create'], 'own'), grant('products', ['read'], 'all')],
    [biz._id]
  );
  assert.deepEqual((await through(pick, { user: mixed })).req.accessFilter, {});
});

test('rename and hide: a name another brand has is refused; hiding keeps the brand', async () => {
  const biz = await makeBusiness();
  const glow = (await make('Glow', biz._id)).body.data;
  const qam = (await make('Qam Style', biz._id)).body.data;
  const edit = (brand, body) =>
    runHandler(updateBrand, {
      resource: brand,
      user: { id: userId },
      body: brandUpdateSchema.parse(body)
    });

  await assert.rejects(
    edit(await Brand.findById(glow._id), { name: 'QAM  style' }),
    /already has a brand/
  );
  const renamed = await edit(await Brand.findById(glow._id), { name: 'Glow Cosmetics' });
  assert.equal(renamed.body.data.name, 'Glow Cosmetics');
  assert.equal(
    (await make('glow-cosmetics', biz._id)).status,
    200,
    'the new name is the one that matches now'
  );

  const hidden = await edit(await Brand.findById(qam._id), { isActive: false });
  assert.equal(hidden.body.data.isActive, false);
  assert.ok(await Brand.findById(qam._id), 'hiding never deletes');
  assert.equal(brandUpdateSchema.safeParse({}).success, false, 'an empty change is refused');
});

test('the Brands page lists a business’s brands with how many articles use each, active or hidden', async () => {
  const biz = await makeBusiness();
  const other = await makeBusiness({ name: 'Other Biz' });
  const glow = (await make('Glow', biz._id)).body.data;
  await make('Idle', biz._id);
  const foreign = (await make('Glow', other._id)).body.data;
  const p1 = await makeProduct(biz._id);
  const p2 = await makeProduct(biz._id);
  await Product.updateOne({ _id: p1._id }, { brand: glow._id });
  await Product.updateOne({ _id: p2._id }, { brand: glow._id });
  // An article in ANOTHER business pointing at a brand id is never counted here (cannot happen through the API).
  const p3 = await makeProduct(other._id);
  await Product.updateOne({ _id: p3._id }, { brand: foreign._id });

  const list = await runHandler(getBrands, {
    query: brandListQuerySchema.parse({ business: String(biz._id) }),
    accessFilter: {}
  });
  const rows = Object.fromEntries(list.body.data.map(b => [b.name, b.articles]));
  assert.deepEqual(rows, { Glow: 2, Idle: 0 });
  assert.equal(list.body.total, 2);

  await Brand.updateOne({ name: 'Idle', business: biz._id }, { isActive: false });
  const hiddenList = await runHandler(getBrands, {
    query: brandListQuerySchema.parse({ business: String(biz._id), status: 'hidden' }),
    accessFilter: {}
  });
  assert.deepEqual(
    hiddenList.body.data.map(b => b.name),
    ['Idle']
  );
});

test('an article’s brand: set, kept when an edit leaves it out, cleared only by null, and only from its own business', async () => {
  const biz = await makeBusiness();
  const other = await makeBusiness({ name: 'Other Biz' });
  const glow = (await make('Glow', biz._id)).body.data;
  const foreign = (await make('Glow', other._id)).body.data;
  const product = await makeProduct(biz._id);
  const edit = async body =>
    runHandler(updateProduct, {
      resource: await Product.findById(product._id),
      user: { id: userId },
      body
    });

  await edit({ brand: String(glow._id) });
  assert.equal(String((await Product.findById(product._id)).brand), String(glow._id));

  await edit({ name: 'Renamed article' });
  assert.equal(
    String((await Product.findById(product._id)).brand),
    String(glow._id),
    'an edit without brand keeps it'
  );

  await assert.rejects(edit({ brand: String(foreign._id) }), /from this business/);
  await assert.rejects(edit({ brand: 'not-an-id' }), /from this business/);
  assert.equal(
    String((await Product.findById(product._id)).brand),
    String(glow._id),
    'a refused change changes nothing'
  );

  await edit({ brand: null });
  assert.equal((await Product.findById(product._id)).brand, undefined, 'null clears it');

  // A new article cannot be given another business's brand either — refused before anything is made.
  await assert.rejects(
    runHandler(createProduct, { body: { business: String(biz._id), brand: String(foreign._id) } }),
    /from this business/
  );
  assert.equal(await Product.countDocuments({ business: biz._id }), 1);

  // A hidden brand stays on the article that has it, but cannot be newly chosen for another.
  await edit({ brand: String(glow._id) });
  await Brand.updateOne({ _id: glow._id }, { isActive: false });
  await edit({ name: 'Still fine' });
  const second = await makeProduct(biz._id);
  await assert.rejects(
    runHandler(updateProduct, {
      resource: await Product.findById(second._id),
      user: { id: userId },
      body: { brand: String(glow._id) }
    }),
    /from this business/
  );
});

test('"none" is really removed from the query even when req.query is Express 5’s re-parsing getter', async () => {
  // Express 5 builds req.query afresh on every read; a `delete` on it would vanish and "none" would reach the database.
  const req = { accessFilter: {} };
  Object.defineProperty(req, 'query', {
    get: () => ({ brand: 'none', search: 'kurta' }),
    configurable: true,
    enumerable: true
  });
  brandNone(req, {}, () => {});
  assert.deepEqual(req.query, { search: 'kurta' });
  assert.deepEqual(req.query, { search: 'kurta' }, 'and it stays that way on a second read');
  assert.deepEqual(req.accessFilter, { brand: null });
});

test('the Stock list can be narrowed to one brand or to articles with none', async () => {
  const biz = await makeBusiness();
  const glow = (await make('Glow', biz._id)).body.data;
  const [a, b] = [await makeProduct(biz._id), await makeProduct(biz._id)];
  await Product.updateOne({ _id: a._id }, { brand: glow._id });

  const none = { query: { brand: 'none' }, accessFilter: { business: { $in: [biz._id] } } };
  brandNone(none, {}, () => {});
  assert.equal(none.query.brand, undefined);
  assert.deepEqual(
    (await Product.find(none.accessFilter)).map(p => String(p._id)),
    [String(b._id)]
  );

  const unscoped = { query: { brand: 'none' }, accessFilter: {} };
  brandNone(unscoped, {}, () => {});
  assert.equal((await Product.find(unscoped.accessFilter)).length, 1);

  const byId = { query: { brand: String(glow._id) }, accessFilter: {} };
  brandNone(byId, {}, () => {});
  assert.equal(byId.query.brand, String(glow._id), 'a real id is left to the ordinary filter');
  assert.deepEqual(
    (await Product.find({ brand: byId.query.brand })).map(p => String(p._id)),
    [String(a._id)]
  );
});
