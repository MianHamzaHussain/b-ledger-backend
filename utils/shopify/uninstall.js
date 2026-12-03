import ShopifyConnection from '../../models/ShopifyConnection.js';
import { NOTIFICATION_TYPES } from '../constants.js';
import { notify } from '../notify.js';

/**
 * The app is gone from a store: the connection stops, its tokens are forgotten and the business is told. One place, because two
 * things reach this conclusion — Shopify's `app/uninstalled` webhook, and the App URL noticing that Shopify no longer accepts
 * a store's token (a reinstall can arrive before the webhook does). Safe to run twice.
 */
export const markUninstalled = async connection => {
  await ShopifyConnection.updateOne(
    { _id: connection._id },
    {
      $set: {
        isActive: false,
        uninstalledAt: new Date(),
        lastError: 'Shopify was disconnected from this store. Press Reconnect to connect it again.'
      },
      $unset: { accessTokenEnc: 1, refreshTokenEnc: 1 }
    }
  );
  await notify({
    business: connection.business,
    type: NOTIFICATION_TYPES.SHOPIFY_ATTENTION,
    title: 'Shopify was disconnected',
    body: 'The app was removed from your Shopify store, so new orders will not come in until you connect it again.',
    link: '/integrations'
  });
};
