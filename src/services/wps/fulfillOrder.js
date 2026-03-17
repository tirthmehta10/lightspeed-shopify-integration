// <your-runner-file>.js  (replace the file you shared with this)
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const axios = require('axios');
const ShopifyOrderFetcher = require('../shopify/fetchUnfulfilledOrders');
const WpsChecker = require('./checkAvailability');

// Required env variables
const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const WPS_API_TOKEN = process.env.WPS_API_TOKEN;

// Behavior flags
const REQUIRE_ALL_SKUS_AVAILABLE = true;
// Toggle: false = pick ONE warehouse for entire order; true = split into multiple POs by warehouse
const SPLIT_WAREHOUSES = String(process.env.SPLIT_WAREHOUSES || 'false').toLowerCase() === 'true';

// Defaults (will be overridden dynamically when needed)
const DEFAULT_WAREHOUSE = 'ID';
const SHIP_VIA = 'BEST';

// Warehouse priority for the "single-warehouse" strategy:
const ORDER_WAREHOUSE_PRIORITY = WpsChecker.getPriority();

if (!SHOPIFY_STORE || !SHOPIFY_ACCESS_TOKEN || !WPS_API_TOKEN) {
  throw new Error('Missing SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN, or WPS_API_TOKEN');
}

function isValidAddress(addr) {
  return addr?.address1 && addr?.city && addr?.provinceCode && addr?.zip;
}

function sanitizePhone(phone) {
  const digits = (phone || '').replace(/\D+/g, '');
  return digits.padEnd(10, '0').substring(0, 15);
}

(async () => {
  const fetcher = new ShopifyOrderFetcher(SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN);
  const checker = new WpsChecker(WPS_API_TOKEN);

  const orders = await fetcher.fetchUnfulfilledOrders();
  if (orders.length === 0) {
    console.log('✅ No unfulfilled orders found.');
    return;
  }

  for (const order of orders) {
    const { orderName, customer, lineItems, fulfillmentStatus } = order;
    const addr = customer.address;

    if (fulfillmentStatus === 'READY_FOR_PICKUP') {
      console.log(`📦 Skipping ${orderName}: Already marked as ready for pickup.`);
      continue;
    }

    if (!isValidAddress(addr)) {
      console.log(`⚠️ Skipping ${orderName}: Invalid shipping address.`);
      continue;
    }

    // 1) Fetch availability for each line
    const perItemAvail = [];
    let hasAnyMissing = false;

    for (const item of lineItems) {
      const avail = await checker.checkSkuAvailability(item.sku);
      if (!avail.exists) {
        console.log(`⛔ ${orderName}: SKU ${item.sku} not found or total=0`);
        hasAnyMissing = true;
      }
      perItemAvail.push({ item, avail });
    }

    if (hasAnyMissing && REQUIRE_ALL_SKUS_AVAILABLE) {
      console.log(`⛔ Skipping ${orderName}: At least one SKU has no stock anywhere.`);
      continue;
    }

    // 2) Branch by strategy
    if (!SPLIT_WAREHOUSES) {
      // ---------- OPTION A: SINGLE-WAREHOUSE FOR ENTIRE ORDER ----------
      let selectedWarehouse = null;

      // Try to find ONE warehouse that can fulfill ALL lines
      for (const wh of ORDER_WAREHOUSE_PRIORITY) {
        const allFitHere = perItemAvail.every(({ item, avail }) => (avail.warehouses?.[wh] || 0) >= item.quantity);
        if (allFitHere) { selectedWarehouse = wh; break; }
      }

      if (!selectedWarehouse) {
        console.log(`⛔ Skipping ${orderName}: No single warehouse can fulfill all line items. Enable SPLIT_WAREHOUSES=true if you want to split POs.`);
        continue;
      }

      const available = [];
      const unavailable = [];
      for (const { item, avail } of perItemAvail) {
        if ((avail.warehouses?.[selectedWarehouse] || 0) >= item.quantity) {
          available.push(item);
        } else {
          unavailable.push(item.sku);
        }
      }

      if (REQUIRE_ALL_SKUS_AVAILABLE && unavailable.length > 0) {
        console.log(`⛔ Skipping ${orderName}: SKUs unavailable in ${selectedWarehouse} — ${unavailable.join(', ')}`);
        continue;
      }

      const po = (orderName || order.orderId).replace(/[^A-Za-z0-9_-]/g, '');

      try {
        const payload = {
          po_number: po,
          default_warehouse: selectedWarehouse,     // 👈 key change
          ship_via: SHIP_VIA,
          ship_name: (customer.name || 'Shopify Customer').substring(0, 30),
          ship_address1: (addr.address1 || '').substring(0, 30),
          ship_address2: (addr.address2 || '').substring(0, 30),
          ship_city: (addr.city || '').substring(0, 17),
          ship_state: (addr.provinceCode || addr.state || '').substring(0, 2).toUpperCase(),
          ship_zip: (addr.zip || '').substring(0, 15),
          ship_phone: sanitizePhone(customer.phone),
          email: (customer.email || '').substring(0, 50)
        };
        Object.keys(payload).forEach((k) => { if (!payload[k]) delete payload[k]; });

        console.log(`📦 Creating Cart for ${orderName} in ${selectedWarehouse} with Payload:`, payload);

        await axios.post('https://api.wps-inc.com/carts', payload, {
          headers: { Authorization: `Bearer ${WPS_API_TOKEN}` }
        });

        for (const item of available) {
          await axios.post(
            `https://api.wps-inc.com/carts/${encodeURIComponent(po)}/items`,
            { item_sku: item.sku, quantity: item.quantity },
            { headers: { Authorization: `Bearer ${WPS_API_TOKEN}` } }
          );
          console.log(`   ➕ Added ${item.quantity} x ${item.sku}`);
        }

        const orderRes = await axios.post(
          'https://api.wps-inc.com/orders',
          { po_number: po },
          { headers: { Authorization: `Bearer ${WPS_API_TOKEN}` } }
        );
        console.log(`✅ Submitted WPS Order #${orderRes.data.order_number} for PO ${po} (Warehouse ${selectedWarehouse})`);
      } catch (err) {
        const errResp = err.response?.data || {};
        console.error(`❌ Error processing PO #${po}: ${errResp.message || err.message}`);
        if (errResp.errors) console.error('   ❗ Errors:', JSON.stringify(errResp.errors, null, 2));
      }

    } else {
      // ---------- OPTION B: SPLIT INTO MULTIPLE POs BY WAREHOUSE ----------
      const groups = new Map(); // warehouseCode => items[]
      const missing = [];

      for (const { item, avail } of perItemAvail) {
        const wh = checker.pickWarehouseForQty(avail, item.quantity);
        if (!wh) {
          missing.push(item.sku);
          continue;
        }
        if (!groups.has(wh)) groups.set(wh, []);
        groups.get(wh).push(item);
      }

      if (REQUIRE_ALL_SKUS_AVAILABLE && (missing.length > 0 || groups.size === 0)) {
        console.log(`⛔ Skipping ${orderName}: SKUs not found with enough qty — ${missing.join(', ')}`);
        continue;
      }

      // Create 1 cart + order per warehouse
      for (const [wh, itemsForWh] of groups.entries()) {
        const poBase = (orderName || order.orderId).replace(/[^A-Za-z0-9_-]/g, '');
        const po = `${poBase}-${wh}`;

        try {
          const payload = {
            po_number: po,
            default_warehouse: wh,                 // 👈 route per group
            ship_via: SHIP_VIA,
            ship_name: (customer.name || 'Shopify Customer').substring(0, 30),
            ship_address1: (addr.address1 || '').substring(0, 30),
            ship_address2: (addr.address2 || '').substring(0, 30),
            ship_city: (addr.city || '').substring(0, 17),
            ship_state: (addr.provinceCode || addr.state || '').substring(0, 2).toUpperCase(),
            ship_zip: (addr.zip || '').substring(0, 15),
            ship_phone: sanitizePhone(customer.phone),
            email: (customer.email || '').substring(0, 50)
          };
          Object.keys(payload).forEach((k) => { if (!payload[k]) delete payload[k]; });

          console.log(`📦 Creating Cart PO ${po} in ${wh} with Payload:`, payload);

          await axios.post('https://api.wps-inc.com/carts', payload, {
            headers: { Authorization: `Bearer ${WPS_API_TOKEN}` }
          });

          for (const item of itemsForWh) {
            await axios.post(
              `https://api.wps-inc.com/carts/${encodeURIComponent(po)}/items`,
              { item_sku: item.sku, quantity: item.quantity },
              { headers: { Authorization: `Bearer ${WPS_API_TOKEN}` } }
            );
            console.log(`   ➕ [${wh}] Added ${item.quantity} x ${item.sku}`);
          }

          const orderRes = await axios.post(
            'https://api.wps-inc.com/orders',
            { po_number: po },
            { headers: { Authorization: `Bearer ${WPS_API_TOKEN}` } }
          );
          console.log(`✅ Submitted WPS Order #${orderRes.data.order_number} for PO ${po} (Warehouse ${wh})`);
        } catch (err) {
          const errResp = err.response?.data || {};
          console.error(`❌ Error processing PO #${po}: ${errResp.message || err.message}`);
          if (errResp.errors) console.error('   ❗ Errors:', JSON.stringify(errResp.errors, null, 2));
        }
      }

      if (missing.length > 0) {
        console.log(`⚠️ ${orderName}: These SKUs could not be allocated anywhere: ${missing.join(', ')}`);
      }
    }
  }
})();
