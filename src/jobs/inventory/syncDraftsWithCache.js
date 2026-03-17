const path = require('path');
const os = require('os');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { fetchShopifyDataCache } = require('../../services/shopify/fetchProductsCache');
const { syncToShopifyDraft } = require('../../services/shopify/syncDraftProducts');
const redis = require('@redis/client').createClient({ url: 'redis://localhost:6379' });

const LOG_DIR = path.resolve(__dirname, '../../../logs/draft');
const LOG_FILE = path.join(LOG_DIR, 'draft-sync.log');
require('fs').mkdirSync(LOG_DIR, { recursive: true });
const logStream = require('fs').createWriteStream(LOG_FILE, { flags: 'w', encoding: 'utf8' });
const baseLog = console.log.bind(console);
const baseError = console.error.bind(console);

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

(async () => {
  try {
    await redis.connect();
    console.log('🔍 Starting missing products check...');

    // Check Redis cache status
    const initialKeys = await redis.keys('*');
    if (initialKeys.length === 0) {
      console.log('🔄 Populating Redis cache...');
      await fetchShopifyDataCache();
    }

    // Fetch data from both sources
    console.log('🧲 Gathering data from LightSpeed and Redis...');
    const [lightSpeedData, shopifyCache] = await Promise.all([
      fetchLightSpeedData(),
      fetchShopifyDataCache()
    ]);

    console.log(`📦 LightSpeed Products: ${lightSpeedData.length}`);
    console.log(`🛍️ Cached Shopify Variants: ${Object.keys(shopifyCache).length}`);

    // Extract valid Shopify SKUs from Redis cache
    const shopifySkus = new Set();
    for (const [key, value] of Object.entries(shopifyCache)) {
      const sku = value.sku?.trim();
      if (sku && sku !== '') {
        shopifySkus.add(sku);
      }
    }

    // Find missing products
    const missingProducts = lightSpeedData.filter(product => {
      const lsSku = product.PartNumber?.trim();
      return lsSku && lsSku !== '' && !shopifySkus.has(lsSku);
    });

    // Generate report
    const report = [
      '\n📊 Missing Products Report:',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      `• Total LightSpeed Products: ${lightSpeedData.length}`,
      `• Unique Shopify SKUs Found: ${shopifySkus.size}`,
      `• Missing Products to Create: ${missingProducts.length}\n`
    ].join('\n');
    console.log(report);

    if (missingProducts.length === 0) {
      console.log('🟢 All products are synchronized!');
      await redis.disconnect();
      return;
    }

    // Confirmation (uncomment for production use)
    // const shouldProceed = await new Promise(resolve => {
    //   process.stdin.resume();
    //   console.log('\nâš ï¸ WARNING: This will create DRAFT products in Shopify');
    //   process.stdout.write('Proceed with synchronization? (y/N) ');
      
    //   const handler = (data) => {
    //     process.stdin.removeListener('data', handler);
    //     resolve(data.toString().trim().toLowerCase() === 'y');
    //   };
      
    //   process.stdin.once('data', handler);
    // });

    // if (!shouldProceed) {
    //   console.log('ðŸ”´ Synchronization canceled');
    //   await redis.disconnect();
    //   return;
    // }

    // Prepare data for syncToShopifyDraft
    console.log('\n🔄 Starting draft product creation...');
    const startTime = Date.now();
    
    // Transform Redis cache data to Shopify API format
    const shopifyProducts = Object.values(shopifyCache).map(item => ({
      sku: item.sku,
      // Add other necessary fields if required by syncToShopifyDraft
    }));

    await syncToShopifyDraft(
      () => Promise.resolve(missingProducts),
      () => Promise.resolve(shopifyProducts)
    );

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n🟢 Draft creation completed in ${duration}s`);
    
    // Optional: Update Redis cache with new products
    //console.log('ðŸ”„ Refreshing Redis cache...');
    //await fetchShopifyDataCache();

  } catch (error) {
    console.error('\n🔴 Error during missing products check:', error.message);
    process.exitCode = 1;
  } finally {
    await redis.disconnect();
    console.log('\n🚫 Redis connection closed');
    logStream.end();
    process.exit();
  }
})();

