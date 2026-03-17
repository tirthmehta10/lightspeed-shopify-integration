const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const axios = require('axios');
const { GraphQLClient, gql } = require('graphql-request');
const dayjs = require('dayjs');
const ShopifyOrderFetcher = require('./fetchUnfulfilledOrders');

// Read env vars
const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const WPS_API_TOKEN = process.env.WPS_API_TOKEN;

if (!SHOPIFY_STORE || !SHOPIFY_ACCESS_TOKEN || !WPS_API_TOKEN) {
  throw new Error('Missing SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN, or WPS_API_TOKEN');
}

// GraphQL client for Shopify
const shopifyClient = new GraphQLClient(`https://${SHOPIFY_STORE}/admin/api/2025-01/graphql.json`, {
  headers: { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN }
});

(async () => {
  // Fetch unfulfilled orders from Shopify (now including fulfillmentOrderId)
  const fetcher = new ShopifyOrderFetcher(SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN);
  const orders = await fetcher.fetchUnfulfilledOrders();

  if (orders.length === 0) {
    console.log('✅ No unfulfilled Shopify orders to check.');
    return;
  }

  // Build a lookup map for sanitized PO numbers to corresponding Shopify orders
  const poMap = {};
  orders.forEach(order => {
    const po = (order.orderName || order.orderId).replace(/[^A-Za-z0-9_-]/g, '');
    if (order.fulfillmentOrderId) {
      poMap[po] = order;
    }
  });

  // Pull WPS orders for the last 7 days
  const fromDate = dayjs().subtract(7, 'day').format('YYYYMMDD');
  const toDate = dayjs().format('YYYYMMDD');
  let wpsOrders = [];
  try {
    const wpsResponse = await axios.get('https://api.wps-inc.com/orders', {
      headers: { Authorization: `Bearer ${WPS_API_TOKEN}` },
      params: { from_date: fromDate, to_date: toDate }
    });
    wpsOrders = wpsResponse.data?.pos || [];
  } catch (err) {
    console.error(`❌ Failed to fetch WPS orders: ${err.message}`);
    return;
  }

  // Process each WPS PO
  for (const wpsOrder of wpsOrders) {
    const po = wpsOrder.po_number;
    const shopifyOrder = poMap[po];
    if (!shopifyOrder) {
      continue; // skip if no matching Shopify order
    }

    // Extract first order detail
    const detail = wpsOrder.order_details && wpsOrder.order_details[0];
    if (!detail) {
      continue;
    }

    const trackingNumbers = detail.tracking_numbers;
    const carrier = detail.ship_via;
    if (!trackingNumbers || trackingNumbers.length === 0 || !carrier) {
      console.log(`⏭️ Skipping ${po}: missing tracking or carrier.`);
      continue;
    }

    const trackingNumber = trackingNumbers[0];
    const fulfillmentOrderId = shopifyOrder.fulfillmentOrderId;

    // Create fulfillment in Shopify
    try {
      const mutation = gql`
        mutation Fulfill($input: FulfillmentCreateV2Input!) {
          fulfillmentCreateV2(input: $input) {
            fulfillment { id }
            userErrors { field message }
          }
        }
      `;
      const input = {
        fulfillmentOrderId,
        trackingInfo: {
          number: trackingNumber,
          company: carrier
        },
          notifyCustomer: true
      };
      const result = await shopifyClient.request(mutation, { input });
      const errors = result.fulfillmentCreateV2.userErrors;

      if (errors && errors.length > 0) {
        console.error(`❌ Failed to fulfill ${po}:`, errors.map(e => e.message).join(', '));
      } else {
        console.log(`✅ Fulfilled ${po}: tracking ${trackingNumber} (${carrier})`);
      }
    } catch (err) {
      console.error(`❌ GraphQL error fulfilling ${po}: ${err.message}`);
    }
  }
})();
