const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const ShopifyOrderFetcher = require('../../services/shopify/fetchUnfulfilledOrders');

(async () => {
  const shopName = process.env.SHOPIFY_STORE;
  const token = process.env.SHOPIFY_ACCESS_TOKEN;

  const fetcher = new ShopifyOrderFetcher(shopName, token);
  const orders = await fetcher.fetchUnfulfilledOrders(168);

  console.log('📦 Unfulfilled Orders (Last 24 Hours):', JSON.stringify(orders, null, 2));
})();
