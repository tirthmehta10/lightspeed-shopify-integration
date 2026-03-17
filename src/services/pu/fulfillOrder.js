// src/services/pu/fulfillOrder.js
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env") });

const ShopifyOrderFetcher = require("../shopify/fetchUnfulfilledOrders");
const PuChecker = require("./checkAvailability");
const { createPuDropshipOrder } = require("./createDropshipOrder");

const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

const REQUIRE_ALL =
  String(process.env.PU_REQUIRE_ALL_SKUS_AVAILABLE || "true").toLowerCase() ===
  "true";

function isValidAddress(addr) {
  return !!(addr?.address1 && addr?.city && addr?.provinceCode && addr?.zip);
}

(async function main() {
  if (!SHOPIFY_STORE || !SHOPIFY_ACCESS_TOKEN) {
    throw new Error("Missing SHOPIFY_STORE or SHOPIFY_ACCESS_TOKEN in .env");
  }

  const fetcher = new ShopifyOrderFetcher(SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN);
  const checker = new PuChecker();

  const orders = await fetcher.fetchUnfulfilledOrders();
  if (!orders.length) {
    console.log("✅ No unfulfilled orders found.");
    return;
  }

  for (const order of orders) {
    const { orderName, customer, lineItems, fulfillmentStatus } = order;
    const addr = customer?.address;

    // OPTIONAL: uncomment to test only one order
    // if (orderName !== "#2919") continue;

    if (fulfillmentStatus === "READY_FOR_PICKUP") {
      console.log(`📦 Skipping ${orderName}: ready for pickup`);
      continue;
    }

    if (!isValidAddress(addr)) {
      console.log(`⚠️ Skipping ${orderName}: invalid shipping address`);
      continue;
    }

    // Use Shopify SKU as input key (we will map to PU normalized via availability)
    const partNumbers = (lineItems || []).map((li) => li.sku).filter(Boolean);

    if (!partNumbers.length) {
      console.log(`⚠️ Skipping ${orderName}: no SKUs found in line items`);
      continue;
    }

    // ✅ Inventory check
    const availabilityMap = await checker.checkMany(partNumbers);

    // ✅ Build PU order line items (use PU normalized partNumber from inventory)
    const puItems = [];
    const missing = [];

    for (let i = 0; i < lineItems.length; i++) {
      const li = lineItems[i];
      const inputSku = String(li.sku || "").trim();
      const qty = Number(li.quantity || 1);

      const avail = availabilityMap.get(inputSku);
      const total = Number(avail?.total || 0);

      // PU returns partNumber without dashes (RRL1, 05100295)
      const puPartNumber = avail?.partNumber || inputSku.replace(/-/g, "");

      if (total >= qty) {
        puItems.push({
          lineNumber: String(i + 1),
          partNumber: puPartNumber, // ✅ send PU part number format
          quantity: qty,
          // shipFromDc: avail?.bestWarehouse, // optional
        });
      } else {
        missing.push(inputSku);
      }
    }

    if (REQUIRE_ALL && missing.length) {
      console.log(`⛔ Skipping ${orderName}: OOS parts: ${missing.join(", ")}`);
      continue;
    }

    if (!puItems.length) {
      console.log(`⛔ Skipping ${orderName}: nothing available to dropship`);
      continue;
    }

    // PO number must be <= 20 chars (your createPuDropshipOrder already truncates)
    const po = String(orderName || order.orderId)
  .replace(/[^A-Za-z0-9_-]/g, "")
  .slice(0, 20);


    try {
      console.log(`📦 Creating PU dropship order for ${orderName}... PO=${po}`);

      const res = await createPuDropshipOrder({
        poNumber: po,
        shipTo: {
          name: customer?.name || "Shopify Customer",
          address1: addr.address1,
          address2: addr.address2 || "",
          city: addr.city,
          state: addr.provinceCode || addr.state || "",
          postalCode: addr.zip,
          country: addr.countryCode || "US",
        },
        items: puItems,
      });

      console.log(`✅ PU dropship submitted for ${po}`);
      console.log("PU Response:", JSON.stringify(res, null, 2));
    } catch (err) {
      const errResp = err.response?.data || err.message;
      console.error(`❌ PU order failed for ${orderName}:`, errResp);
    }
  }
})();
