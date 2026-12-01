import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  runHandler,
  userId
} from './helpers/db.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Brand from '../models/Brand.js';
import Business from '../models/Business.js';
import '../models/Category.js';
import { createOrder, updateOrder, updateOrderStatus } from '../controllers/orderController.js';
import { createBrand, updateBrand } from '../controllers/brandController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { brandUpdateSchema } from '../schemas/brands.js';
import { businessUpdateSchema } from '../schemas/businesses.js';
import advancedResults from '../middlewares/advancedResults.js';
import { ORDER_LIST_FIELDS, ORDER_SEARCH_FIELDS } from '../utils/orderListFields.js';
import { parcelFor } from '../utils/couriers/booking.js';
import {
  setup as exchangeSetup,
  shakira,
  swap,
  lineOf,
  item as exchangeItem
} from './helpers/exchange.js';

/**
 * The brand on an order line. It comes from the article, the person taking the order may change it on that line (or
 * clear it), the order keeps the brand's NAME as it was, and a brand renamed later changes orders not yet dispatched only.
 */
before(connect);
after(disconnect);
afterEach(clear);

const addBrand = async (biz, name) =>
  (await runHandler(createBrand, { body: { business: String(biz._id), name } })).body.data;

async function setup() {
  const biz = await makeBusiness();
  const suit = await makeProduct(biz._id, [
    { label: 'M', costPrice: 1000, salePrice: 3000, stock: 20 }
  ]);
  const serum = await makeProduct(biz._id, [
    { label: 'One', costPrice: 200, salePrice: 900, stock: 20 }
  ]);
  await Product.updateOne({ _id: suit._id }, { name: 'Lawn Suit' });
  await Product.updateOne({ _id: serum._id }, { name: 'Serum' });
  const qam = await addBrand(biz, 'Qam Style');
  const glow = await addBrand(biz, 'Glow');
  await Product.updateOne({ _id: suit._id }, { brand: qam._id });
  await Product.updateOne({ _id: serum._id }, { brand: glow._id });
  return { biz, suit, serum, qam, glow };
}

const line = (product, extra = {}) => ({
  product: String(product._id),
  variantId: String(product.variants[0]._id),
  quantity: 1,
  unitPrice: 1000,
  ...extra
});
const place = async (ctx, items, extra = {}) =>
  Order.findById(
    (
      await runHandler(createOrder, {
        body: orderCreateSchema.parse({
          business: String(ctx.biz._id),
          customerName: 'Hina',
          contactNumber: '03001112222',
          items,
          ...extra
        })
      })
    ).body.data._id
  );
const edit = async (order, items) =>
  Order.findById(
    (
      await runHandler(updateOrder, {
        resource: await Order.findById(order._id),
        user: { id: userId },
        body: orderCreateSchema.parse({
          business: String(order.business),
          customerName: 'Hina',
          contactNumber: '03001112222',
          items
        })
      })
    ).body.data._id
  );
const stockOf = async product => (await Product.findById(product._id)).variants[0].stock;

test('a new line takes the article’s brand, and the order keeps its name', async () => {
  const ctx = await setup();
  const order = await place(ctx, [line(ctx.suit), line(ctx.serum)]);
  assert.equal(order.items[0].brandName, 'Qam Style');
  assert.equal(String(order.items[0].brand), String(ctx.qam._id));
  assert.equal(order.items[1].brandName, 'Glow');
});

test('the person taking the order can pick another brand for a line, or clear it', async () => {
  const ctx = await setup();
  const order = await place(ctx, [
    line(ctx.suit, { brand: String(ctx.glow._id) }),
    line(ctx.serum, { brand: null })
  ]);
  assert.equal(order.items[0].brandName, 'Glow', 'their choice wins over the article’s');
  assert.equal(order.items[1].brandName, undefined, 'null = no brand on this line');
  assert.equal(order.items[1].brand, undefined);
});

test('an article with no brand gives a line with no brand; a line can still be given one', async () => {
  const ctx = await setup();
  await Product.updateOne({ _id: ctx.suit._id }, { $unset: { brand: 1 } });
  const plain = await place(ctx, [line(ctx.suit)]);
  assert.equal(plain.items[0].brandName, undefined);
  const chosen = await place(ctx, [line(ctx.suit, { brand: String(ctx.qam._id) })]);
  assert.equal(chosen.items[0].brandName, 'Qam Style');
});

test('another business’s brand is refused and nothing is reserved; a hidden brand is not carried onto a new line', async () => {
  const ctx = await setup();
  const other = await makeBusiness({ name: 'Other Biz' });
  const foreign = await addBrand(other, 'Glow');
  const before = await stockOf(ctx.suit);
  await assert.rejects(
    runHandler(createOrder, {
      body: orderCreateSchema.parse({
        business: String(ctx.biz._id),
        customerName: 'Hina',
        contactNumber: '03001112222',
        items: [line(ctx.suit, { brand: String(foreign._id) })]
      })
    }),
    /from this business/
  );
  assert.equal(await stockOf(ctx.suit), before, 'a refused order took no stock');
  assert.equal(await Order.countDocuments(), 0);

  await Brand.updateOne({ _id: ctx.qam._id }, { isActive: false });
  const order = await place(ctx, [line(ctx.suit)]);
  assert.equal(order.items[0].brandName, undefined, 'a hidden brand is not put on a new line');
  await assert.rejects(
    place(ctx, [line(ctx.suit, { brand: String(ctx.qam._id) })]),
    /from this business/
  );
});

test('editing an order: the brand can change, the timeline says so, and a hidden brand already on the line may stay', async () => {
  const ctx = await setup();
  const order = await place(ctx, [line(ctx.suit)]);
  const changed = await edit(order, [line(ctx.suit, { brand: String(ctx.glow._id) })]);
  assert.equal(changed.items[0].brandName, 'Glow');
  const event = changed.activity.find(e => e.text === 'Brand changed on Lawn Suit');
  assert.ok(event, 'the timeline names the line');
  assert.equal(event.from, 'Qam Style');
  assert.equal(event.to, 'Glow');

  // Hidden later: the line keeps it through another edit (the form sends the same id back)…
  await Brand.updateOne({ _id: ctx.glow._id }, { isActive: false });
  const kept = await edit(changed, [line(ctx.suit, { brand: String(ctx.glow._id), quantity: 2 })]);
  assert.equal(kept.items[0].brandName, 'Glow');
  // …but the same hidden brand cannot be put on a different order.
  await assert.rejects(
    place(ctx, [line(ctx.suit, { brand: String(ctx.glow._id) })]),
    /from this business/
  );

  const cleared = await edit(kept, [line(ctx.suit, { brand: null })]);
  assert.equal(cleared.items[0].brandName, undefined);
  assert.ok(
    cleared.activity.some(e => e.text === 'Brand changed on Lawn Suit' && e.to === 'No brand')
  );
});

test('a brand renamed changes open orders but not one that was dispatched', async () => {
  const ctx = await setup();
  const open = await place(ctx, [line(ctx.suit)]);
  const sent = await place(ctx, [line(ctx.suit)]);
  const courier = (await import('./helpers/db.js')).makeParty;
  const party = await courier(ctx.biz._id, 'courier');
  await runHandler(updateOrderStatus, {
    resource: await Order.findById(sent._id),
    body: orderStatusSchema.parse({
      status: 'dispatched',
      courier: String(party._id),
      trackingId: 'TRK1'
    })
  });

  await runHandler(updateBrand, {
    resource: await Brand.findById(ctx.qam._id),
    user: { id: userId },
    body: brandUpdateSchema.parse({ name: 'Qam Style Lawn' })
  });

  assert.equal(
    (await Order.findById(open._id)).items[0].brandName,
    'Qam Style Lawn',
    'an open order follows'
  );
  assert.equal(
    (await Order.findById(sent._id)).items[0].brandName,
    'Qam Style',
    'a dispatched one keeps what it went out under'
  );
});

test('the slip’s contents are grouped by brand, and are exactly the old text with no brand or with the switch off', async () => {
  const ctx = await setup();
  const mixed = await place(ctx, [
    line(ctx.suit, { quantity: 2 }),
    line(ctx.serum),
    line(ctx.suit, { brand: String(ctx.qam._id) })
  ]);
  const parcel = (order, brands) =>
    parcelFor(order, 'P1', { names: undefined, courier: 'PostEx', brands }).orderDetail;
  const fill = order => {
    order.deliveryAddress = 'House 1, Street 2';
    order.city = 'Lahore';
    return order;
  };

  // Two brands: one group per brand in the order they first appear.
  assert.equal(
    parcel(fill(mixed), true),
    'Qam Style: Lawn Suit (M) x2, Lawn Suit (M) · Glow: Serum (One)'
  );

  // One brand on the whole parcel: the label once.
  const one = fill(await place(ctx, [line(ctx.suit)]));
  assert.equal(parcel(one, true), 'Qam Style: Lawn Suit (M)');

  // A line with no brand goes last, unlabelled; custom work too.
  await Product.updateOne({ _id: ctx.serum._id }, { $unset: { brand: 1 } });
  const withPlain = fill(await place(ctx, [line(ctx.serum), line(ctx.suit)]));
  assert.equal(parcel(withPlain, true), 'Qam Style: Lawn Suit (M) · Serum (One)');

  // No brand anywhere, or the switch off: exactly today's text.
  await Product.updateOne({ _id: ctx.suit._id }, { $unset: { brand: 1 } });
  const none = fill(await place(ctx, [line(ctx.suit), line(ctx.serum)]));
  assert.equal(parcel(none, true), 'Lawn Suit (M), Serum (One)');
  assert.equal(parcel(mixed, false), 'Lawn Suit (M) x2, Serum (One), Lawn Suit (M)');
  assert.equal(
    parcel(mixed, undefined),
    'Lawn Suit (M) x2, Serum (One), Lawn Suit (M)',
    'off unless asked'
  );
  assert.ok(parcel(mixed, true).length <= 300);
});

test('a business prints the brand on the slip unless it turned that off', async () => {
  const biz = await makeBusiness();
  assert.equal((await Business.findById(biz._id)).brandOnSlip, true);
  assert.equal(businessUpdateSchema.parse({ brandOnSlip: false }).brandOnSlip, false);
  assert.equal(businessUpdateSchema.safeParse({ brandOnSlip: 'no' }).success, false);
});

test('the Orders list shows the brand, filters by one, and finds an order by a brand name', async () => {
  const ctx = await setup();
  const qamOrder = await place(ctx, [line(ctx.suit)]);
  const glowOrder = await place(ctx, [line(ctx.serum)]);
  const mixed = await place(ctx, [line(ctx.suit), line(ctx.serum)]);
  assert.ok(ORDER_LIST_FIELDS.includes('items.brandName'));

  const ask = async query => {
    const req = { query, accessFilter: { business: { $in: [ctx.biz._id] } } };
    const res = {};
    await new Promise((resolve, reject) =>
      advancedResults(
        Order,
        null,
        ORDER_SEARCH_FIELDS,
        ORDER_LIST_FIELDS
      )(req, res, err => (err ? reject(err) : resolve()))
    );
    return res.advancedResults.data;
  };
  const ids = rows => rows.map(r => String(r._id)).sort();

  const byFilter = await ask({ 'items.brand': String(ctx.glow._id) });
  assert.deepEqual(
    ids(byFilter),
    ids([glowOrder, mixed]),
    'a mixed parcel appears under both its brands'
  );
  assert.equal(
    byFilter[0].items[0].brandName !== undefined,
    true,
    'the row carries the brand name'
  );

  const bySearch = await ask({ search: 'qam' });
  assert.deepEqual(ids(bySearch), ids([qamOrder, mixed]));
  const none = await ask({ search: 'nothing-like-this' });
  assert.equal(none.length, 0);
});

test('a swap at the door builds the replacement’s lines with the same brand rules', async () => {
  const ctx = await exchangeSetup();
  const glow = await addBrand(ctx.biz, 'Glow');
  await Product.updateOne({ _id: ctx.product._id }, { brand: glow._id });
  const original = await shakira(ctx);

  // Left out: the article's brand. An explicit id or null is honoured, exactly as on the order form.
  const keeps = await swap(ctx, original, {
    lines: [{ line: lineOf(original, 0), quantity: 1 }],
    items: [exchangeItem(ctx, 'S', 20000)],
    deliveryCharge: 300
  });
  assert.equal(keeps.items[0].brandName, 'Glow');

  const second = await shakira(ctx);
  const cleared = await swap(ctx, second, {
    lines: [{ line: lineOf(second, 0), quantity: 1 }],
    items: [{ ...exchangeItem(ctx, 'S', 20000), brand: null }],
    deliveryCharge: 300
  });
  assert.equal(cleared.items[0].brandName, undefined);
});
