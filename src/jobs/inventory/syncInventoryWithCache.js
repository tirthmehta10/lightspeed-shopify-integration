const path = require('path');
const fs = require('fs');
const os = require('os');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { fetchShopifyDataCache } = require('../../services/shopify/fetchProductsCache');
const { syncToShopify } = require('../../services/shopify/syncPricesInventory');
const { fetchWPSDetailsBySkus } = require('../../services/wps/fetchSkuDetails');
const { fetchPuInventory } = require('../../services/pu/fetchInventory');

const redis = require('@redis/client').createClient({ url: 'redis://localhost:6379' });

// ----------------------- helpers -----------------------

const LOG_DIR = path.resolve(__dirname, '../../../logs/daily sync');
const LOG_FILE = path.join(LOG_DIR, 'testLightSpeedToRedisSync.log');
fs.mkdirSync(LOG_DIR, { recursive: true });
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'w', encoding: 'utf8' });
const baseLog = console.log.bind(console);
const baseError = console.error.bind(console);

process.stdout.setDefaultEncoding('utf8');
process.stderr.setDefaultEncoding('utf8');

function writeLog(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  logStream.write(line + os.EOL);
}

console.log = (...args) => {
  baseLog(...args);
  writeLog(...args);
};

console.error = (...args) => {
  baseError(...args);
  writeLog(...args);
};

function toObject(val) {
  try { return typeof val === 'string' ? JSON.parse(val) : val; }
  catch { return null; }
}

function indexBySku(items, getSku) {
  const map = new Map();
  for (const it of items) {
    const sku = getSku(it);
    if (sku) map.set(sku, it);
  }
  return map;
}

function toQty(v) {
  if (v === null || v === undefined) return 0;
  const s = String(v).trim().toLowerCase();
  if (s === 'null' || s === 'na' || s === '') return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function normalizePuSku(sku) {
  return String(sku || '').replace(/-/g, '').trim();
}

// ----------------------- main -------------------------

(async () => {
  try {
    await redis.connect();
    console.log(`🔍 Checking Redis cache status...`);

    // Ensure Redis has initial cache
    const initialKeys = await redis.keys('*');
    if (initialKeys.length === 0) {
      console.log('🔄 Redis cache empty - fetching from Shopify first...');
      await fetchShopifyDataCache();
    }

    console.log(`🧲 Fetching all products from LightSpeed & Redis Cache...`);
    const [lightSpeedData, shopifyCache] = await Promise.all([
      fetchLightSpeedData(),
      fetchShopifyDataCache()
    ]);

    console.log(`📦 LightSpeed Products: ${lightSpeedData.length}`);
    console.log(`🛍️ Shopify Products (cached): ${Object.keys(shopifyCache).length}`);

    // Filter active products from cache
    const activeCacheProducts = [];
    for (const [sku, value] of Object.entries(shopifyCache)) {
      const product = toObject(value);
      if (!product) continue;
      if (product.status?.toUpperCase() === 'ACTIVE') {
        activeCacheProducts.push([sku, product]);
      }
    }
    console.log(`🟢 Active Products in Cache: ${activeCacheProducts.length}`);

    // Index LightSpeed by SKU for faster lookup
    const lsBySku = indexBySku(lightSpeedData, (p) => p.PartNumber);

    // Collect WP SKUs and batch-fetch WPS totals
    const wpSkus = [];
    for (const [sku] of activeCacheProducts) {
      const lsProduct = lsBySku.get(sku);
      if (lsProduct?.SupplierCode === 'WP') wpSkus.push(sku);
    }

    const wpsTotals = new Map(); // sku -> total
    const wpsPrices = new Map(); // sku -> list_price
    if (wpSkus.length) {
      console.log(`🔄 Fetching WPS totals for ${wpSkus.length} WP SKUs...`);
      const wpsItems = await fetchWPSDetailsBySkus(wpSkus);
      for (const item of wpsItems) {
        const sku = item?.sku;
        const total = item?.inventory?.data?.total ?? 0;
        if (sku) {
          wpsTotals.set(sku, Number(total) || 0);
          wpsPrices.set(sku, Number(item?.list_price) || 0);
        }
      }
      console.log(`✅ WPS totals ready for ${wpsTotals.size} SKUs.`);
    }

    // Collect PU SKUs and batch-fetch PU totals
    const puSkus = [];
    for (const [sku] of activeCacheProducts) {
      const lsProduct = lsBySku.get(sku);
      if (lsProduct?.SupplierCode === 'PU') puSkus.push(sku);
    }

    const puTotals = new Map(); // normalized sku -> total
    const puFound = new Set();  // normalized sku found in PU response
    if (puSkus.length) {
      console.log(`🔄 Fetching PU totals for ${puSkus.length} PU SKUs...`);
      const puRaw = await fetchPuInventory(puSkus);
      for (const rec of puRaw || []) {
        const partNumber = normalizePuSku(rec?.partNumber);
        if (!partNumber) continue;
        puFound.add(partNumber);
        let total = 0;
        for (const w of rec?.warehouses || []) {
          total += toQty(w?.quantity);
        }
        puTotals.set(partNumber, total);
      }
      console.log(`✅ Fetched ${puRaw.length} PU items for ${puSkus.length} SKUs.`);
      console.log(`✅ PU totals ready for ${puTotals.size} SKUs.`);
    }

    // Track changes
    const changes = [];
    const setProductInCache = async (sku, product) => {
      const ttl = await redis.ttl(sku);
      if (ttl > 0) await redis.setEx(sku, ttl, JSON.stringify(product));
      else await redis.set(sku, JSON.stringify(product));
    };

    // Inventory + price comparison
    let updatedFromWps = 0;
    let updatedFromPu = 0;
    let updatedFromLs = 0;

    for (const [sku, shopifyProduct] of activeCacheProducts) {
      const lsProduct = lsBySku.get(sku);
      const inventoryDetails = shopifyProduct.inventoryDetails || {};
      let committed = 0, available = 0, on_hand = 0;

      if (Array.isArray(inventoryDetails)) {
        committed = inventoryDetails.find(i => i.name === 'committed')?.quantity || 0;
        available = inventoryDetails.find(i => i.name === 'available')?.quantity || 0;
        on_hand = inventoryDetails.find(i => i.name === 'on_hand')?.quantity || 0;
      } else {
        committed = inventoryDetails.committed || 0;
        available = inventoryDetails.available || 0;
        on_hand = inventoryDetails.on_hand || 0;
      }

      // Missing LightSpeed product â†’ zero out inventory if cache shows >0
      if (!lsProduct) {
        if (available > 0 || on_hand > 0) {
          shopifyProduct.inventory = 0;
          if (Array.isArray(shopifyProduct.inventoryDetails)) {
            shopifyProduct.inventoryDetails.forEach(item => {
              if (['available', 'on_hand', 'committed'].includes(item.name)) item.quantity = 0;
            });
          } else {
            shopifyProduct.inventoryDetails = { available: 0, on_hand: 0, committed: 0 };
          }
          await setProductInCache(sku, shopifyProduct);
          changes.push({
            field: 'inventory',
            productId: shopifyProduct.productId,
            variantId: shopifyProduct.variantId,
            sku,
            oldValue: available,
            newValue: 0
          });
        }
        continue;
      }

      // Decide expected available (WPS/PU when >0, else fall back to LightSpeed)
      let expectedAvailable;
      if (lsProduct.SupplierCode === 'WP') {
        const wpsAvail = wpsTotals.get(sku);
        if (typeof wpsAvail === 'number' && wpsAvail > 0) {
          expectedAvailable = wpsAvail;
        } else {
          const lsAvailable = Number(lsProduct.Avail) || 0;
          expectedAvailable = Math.max(lsAvailable - (Number(committed) || 0), 0);
        }
      } else if (lsProduct.SupplierCode === 'PU') {
        const puKey = normalizePuSku(sku);
        if (puFound.has(puKey)) {
          const puAvail = puTotals.get(puKey);
          if (typeof puAvail === 'number' && puAvail > 0) {
            expectedAvailable = puAvail;
          } else {
            const lsAvailable = Number(lsProduct.Avail) || 0;
            expectedAvailable = Math.max(lsAvailable - (Number(committed) || 0), 0);
          }
        } else {
          const lsAvailable = Number(lsProduct.Avail) || 0;
          expectedAvailable = Math.max(lsAvailable - (Number(committed) || 0), 0);
        }
      } else {
        const lsAvailable = Number(lsProduct.Avail) || 0;
        expectedAvailable = Math.max(lsAvailable - (Number(committed) || 0), 0);
      }

      // Update inventory if mismatch
      if (expectedAvailable !== available) {
        shopifyProduct.inventory = expectedAvailable;

        if (Array.isArray(shopifyProduct.inventoryDetails)) {
          shopifyProduct.inventoryDetails.forEach(item => {
            if (item.name === 'available' || item.name === 'on_hand') item.quantity = expectedAvailable;
            if (item.name === 'committed') item.quantity = 0;
          });
        } else {
          shopifyProduct.inventoryDetails = {
            available: expectedAvailable,
            on_hand: expectedAvailable,
            committed: 0
          };
        }

        await setProductInCache(sku, shopifyProduct);
        changes.push({
          field: 'inventory',
          productId: shopifyProduct.productId,
          variantId: shopifyProduct.variantId,
          sku,
          oldValue: available,
          newValue: expectedAvailable
        });

        if (lsProduct.SupplierCode === 'WP') updatedFromWps++;
        else if (lsProduct.SupplierCode === 'PU') updatedFromPu++;
        else updatedFromLs++;
      }

      // Price logic (WPS for WP supplier, else LightSpeed)
      let newPrice;
      if (lsProduct.SupplierCode === 'WP') {
        const wpsPrice = wpsPrices.get(sku);
        if (Number(wpsPrice) > 0) newPrice = wpsPrice;
        else newPrice = lsProduct.specialprice3 > 0 ? lsProduct.specialprice3 : lsProduct.CurrentActivePrice;
      } else {
        newPrice = lsProduct.specialprice3 > 0 ? lsProduct.specialprice3 : lsProduct.CurrentActivePrice;
      }
      if (newPrice !== shopifyProduct.price) {
        const oldPrice = shopifyProduct.price;
        shopifyProduct.price = newPrice;
        await setProductInCache(sku, shopifyProduct);
        changes.push({
          field: 'price',
          productId: shopifyProduct.productId,
          variantId: shopifyProduct.variantId,
          sku,
          oldValue: oldPrice,
          newValue: newPrice
        });
      }
    }

    // Detailed change logging
    if (changes.length > 0) {
      console.log(`\n❌ Found ${changes.length} mismatches and applied updates:`);
      changes.forEach((change, index) => {
        console.log(`\n${index + 1}. SKU: ${change.sku}`);
        console.log(`   Field: ${change.field}`);
        console.log(`   Old Value: ${change.oldValue}`);
        console.log(`   New Value: ${change.newValue}`);
        console.log(`   Variant ID: ${change.variantId}`);
      });
      console.log(`\n📊 Inventory updates summary:`);
      console.log(`   From WPS totals (WP supplier): ${updatedFromWps}`);
      console.log(`   From PU totals (PU supplier): ${updatedFromPu}`);
      console.log(`   From LightSpeed (non-WP): ${updatedFromLs}`);
    } else {
      console.log(`\n✅ No mismatches found in cache. All data is in sync.`);
    }

    // Sync changes to Shopify
    if (changes.length > 0) {
      console.log(`\n🚀 Starting Shopify sync for ${changes.length} changes...`);
      try {
        const shopifyProductsArray = Object.values(shopifyCache).map(toObject).filter(Boolean);
        const syncResults = await syncToShopify(changes, shopifyProductsArray);

        console.log(`\n✅ Shopify Sync Results:`);
        console.log(`   Succeeded: ${syncResults.succeeded}`);
        console.log(`   Failed: ${syncResults.failed}`);

        if (syncResults.failed > 0) {
          console.log(`\n❌ Sync Errors:`);
          (syncResults.errors || []).forEach((error, index) => {
            console.log(`\n${index + 1}. ${error.message}`);
            if (error.field) console.log(`   Field: ${error.field}`);
            if (error.variantIds) console.log(`   Variants: ${error.variantIds.join(', ')}`);
          });
        }
      } catch (syncError) {
        console.error('🚨 Shopify sync failed:', syncError.message);
        throw syncError;
      }
    }

    // Final verification (respect WPS for WP, PU for PU, LS for others)
    const remainingMismatches = [];
    for (const [sku] of activeCacheProducts) {
      const freshRaw = await redis.get(sku);
      if (!freshRaw) continue;
      const fresh = JSON.parse(freshRaw);

      const lsProduct = lsBySku.get(sku);

      if (!lsProduct) {
        if (fresh.inventory > 0) {
          remainingMismatches.push({
            sku,
            field: 'inventory',
            shopifyValue: fresh.inventory,
            lightSpeedValue: 'N/A'
          });
        }
        continue;
      }

      let expectedAvail;
      if (lsProduct.SupplierCode === 'WP') {
        const wpsAvail = wpsTotals.get(sku);
        if (typeof wpsAvail === 'number' && wpsAvail > 0) {
          expectedAvail = wpsAvail;
        } else {
          const committedFresh = fresh.inventoryDetails?.committed || 0;
          expectedAvail = Math.max((Number(lsProduct.Avail) || 0) - (Number(committedFresh) || 0), 0);
        }
      } else if (lsProduct.SupplierCode === 'PU') {
        const puKey = normalizePuSku(sku);
        if (puFound.has(puKey)) {
          const puAvail = puTotals.get(puKey);
          if (typeof puAvail === 'number' && puAvail > 0) {
            expectedAvail = puAvail;
          } else {
            const committedFresh = fresh.inventoryDetails?.committed || 0;
            expectedAvail = Math.max((Number(lsProduct.Avail) || 0) - (Number(committedFresh) || 0), 0);
          }
        } else {
          const committedFresh = fresh.inventoryDetails?.committed || 0;
          expectedAvail = Math.max((Number(lsProduct.Avail) || 0) - (Number(committedFresh) || 0), 0);
        }
      } else {
        const committedFresh = fresh.inventoryDetails?.committed || 0;
        expectedAvail = Math.max((Number(lsProduct.Avail) || 0) - (Number(committedFresh) || 0), 0);
      }

      if (fresh.inventory !== expectedAvail) {
        remainingMismatches.push({
          sku,
          field: 'inventory',
          shopifyValue: fresh.inventory,
          lightSpeedValue: expectedAvail
        });
      }

      let expectedPrice;
      if (lsProduct.SupplierCode === 'WP') {
        const wpsPrice = wpsPrices.get(sku);
        if (Number(wpsPrice) > 0) expectedPrice = wpsPrice;
        else expectedPrice = lsProduct.specialprice3 > 0 ? lsProduct.specialprice3 : lsProduct.CurrentActivePrice;
      } else {
        expectedPrice = lsProduct.specialprice3 > 0 ? lsProduct.specialprice3 : lsProduct.CurrentActivePrice;
      }
      if (fresh.price !== expectedPrice) {
        remainingMismatches.push({
          sku,
          field: 'price',
          shopifyValue: fresh.price,
          lightSpeedValue: expectedPrice
        });
      }
    }

    if (remainingMismatches.length > 0) {
      console.log(`\n⚠️ Remaining mismatches: ${remainingMismatches.length}`);
      remainingMismatches.forEach((m, i) => {
        console.log(`\n${i + 1}. SKU: ${m.sku}`);
        console.log(`   Field: ${m.field}`);
        console.log(`   Shopify Value: ${m.shopifyValue}`);
        console.log(`   LightSpeed/WPS Value: ${m.lightSpeedValue}`);
      });
    } else {
      console.log(`\n✅ All mismatches resolved`);
    }

    await redis.disconnect();
    console.log("🚫 Process complete");
  } catch (err) {
    console.error('🚨 Sync failed:', err.message);
  }
  finally {
    logStream.end();
  }
})();

