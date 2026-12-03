import ShopifyApp from '../models/ShopifyApp.js';
import ShopifyConnection from '../models/ShopifyConnection.js';
import ShopifyHold from '../models/ShopifyHold.js';
import ShopifyVariantLink from '../models/ShopifyVariantLink.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import logger from '../utils/logger.js';
import { assertBusinessInScope } from '../utils/shopify/connect.js';
import { appCredentials } from '../utils/shopify/oauth.js';
import { retryHolds } from '../utils/shopify/importer.js';
import { actorFor, syncConnection } from '../utils/shopify/sync.js';

/**
 * The Shopify connection of a business — one place to connect the store, see how it is doing, and fix the orders
 * that could not come in by themselves. Tokens are saved encrypted and never sent back.
 *
 * @route  GET    /api/v1/integrations/shopify?business=            (integrations:read — scoped)
 * @route  DELETE /api/v1/integrations/shopify?business=            (integrations:update)
 * @route  POST   /api/v1/integrations/shopify/sync                 (integrations:update, once a minute)
 * @route  GET    /api/v1/integrations/shopify/holds?business=      (integrations:read)
 * @route  POST   /api/v1/integrations/shopify/links                (integrations:update)
 * @route  POST   /api/v1/integrations/shopify/holds/:id/ignore     (integrations:update)
 */

const assertInScope = assertBusinessInScope;

/**
 * What can this business do to connect? `configured`: the app that serves it (the public one, or one an admin gave this business)
 * has its Client ID and secret, and the server knows its own public address.
 * `oneClick`: it also has an install link, so the big Connect Shopify button works too. The screen shows only what can work.
 */
const readiness = async business => {
  const app = appCredentials(await ShopifyApp.findOne({ business }).select('+clientSecretEnc'));
  const configured = Boolean(app.clientId && app.clientSecret && process.env.API_PUBLIC_URL);
  return { configured, oneClick: configured && Boolean(app.installUrl) };
};

const view = async (connection, business) => {
  const { configured, oneClick } = await readiness(business ?? connection?.business);
  if (!connection) return { connected: false, configured, oneClick };
  const [imported, waiting] = await Promise.all([
    Order.countDocuments({ business: connection.business, shopifyOrderIds: { $exists: true } }),
    ShopifyHold.countDocuments({ business: connection.business, status: 'open' })
  ]);
  const oauth = connection.authType === 'oauth';
  return {
    connected: true,
    configured,
    oneClick,
    authType: connection.authType,
    // A stopped connection cannot work until it is connected again (the store removed the app, or Shopify refused). One made the
    // old way (typed keys, removed in Round 23) can never work, so it asks for the same.
    needsReconnect: !connection.isActive || !oauth,
    shop: connection.shop,
    shopName: connection.shopName ?? null,
    isActive: connection.isActive,
    goLiveAt: connection.goLiveAt,
    lastSyncAt: connection.lastSyncAt ?? null,
    lastError: connection.lastError ?? null,
    webhookActive: Boolean(connection.webhookActive),
    imported,
    waiting
  };
};

export const getShopify = asyncHandler(async (req, res) => {
  const { business } = req.query;
  if (!business) throw new ErrorResponse('Choose a business', 400);
  assertInScope(req, business);
  const connection = await ShopifyConnection.findOne({ business });
  res.status(200).json({ success: true, data: await view(connection, business) });
});

export const disconnectShopify = asyncHandler(async (req, res) => {
  const { business } = req.query;
  if (!business) throw new ErrorResponse('Choose a business', 400);
  assertInScope(req, business);
  // The orders already brought in stay; only the saved secret, token and the link go.
  await ShopifyConnection.deleteOne({ business });
  logger.info({ userId: req.user.id, business: String(business) }, 'shopify disconnected');
  res.status(200).json({ success: true, data: { connected: false } });
});

const syncedAt = new Map();
const COOLDOWN_MS = 60_000;
export const clearShopifyCooldown = () => syncedAt.clear();

export const syncNow = asyncHandler(async (req, res) => {
  const { business } = req.body;
  assertInScope(req, business);
  const connection = await ShopifyConnection.findOne({ business });
  if (!connection) throw new ErrorResponse('Shopify is not connected for this business', 400);

  const last = syncedAt.get(String(business));
  if (last && Date.now() - last < COOLDOWN_MS) {
    const wait = Math.ceil((COOLDOWN_MS - (Date.now() - last)) / 1000);
    throw new ErrorResponse(`Checked a moment ago — try again in ${wait} seconds`, 429);
  }
  syncedAt.set(String(business), Date.now());

  const tally = await syncConnection(connection._id, { retry: true });
  res.status(200).json({ success: true, data: tally });
});

export const listHolds = asyncHandler(async (req, res) => {
  const { business } = req.query;
  if (!business) throw new ErrorResponse('Choose a business', 400);
  assertInScope(req, business);
  const holds = await ShopifyHold.find({ business, status: 'open' })
    .select('-raw')
    .sort('shopifyCreatedAt');
  res.status(200).json({ success: true, count: holds.length, data: holds });
});

export const linkVariant = asyncHandler(async (req, res) => {
  const { business, shopifyVariantId, shopifyTitle, product, variantId } = req.body;
  assertInScope(req, business);

  const found = await Product.findOne({ _id: product, business, 'variants._id': variantId });
  if (!found) throw new ErrorResponse('That stock item is not in this business', 400);

  await ShopifyVariantLink.updateOne(
    { business, shopifyVariantId },
    { $set: { product, variantId, shopifyTitle, madeBy: 'person' } },
    { upsert: true }
  );

  // Everything that was waiting for this match can now go through.
  const connection = await ShopifyConnection.findOne({ business });
  const tally = connection
    ? await retryHolds(connection, await actorFor(connection))
    : { created: 0, merged: 0, held: 0, skipped: 0 };
  res.status(200).json({ success: true, data: tally });
});

export const ignoreHold = asyncHandler(async (req, res) => {
  const hold = await ShopifyHold.findById(req.params.id);
  if (!hold) throw new ErrorResponse('Not found', 404);
  assertInScope(req, hold.business);
  await ShopifyHold.updateOne(
    { _id: hold._id },
    { $set: { status: 'ignored', resolvedAt: new Date() }, $unset: { raw: 1 } }
  );
  res.status(200).json({ success: true, data: {} });
});
