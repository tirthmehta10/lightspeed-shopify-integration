const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { fetchShopifyData } = require('../../services/shopify/fetchProducts');
const { syncToShopifyDraft } = require('../../services/shopify/syncDraftProducts');

async function runSyncTest() {
  try {
    console.log('🟡 Starting synchronization test...');
    
    // Parallel data fetching with progress indicators
    const [lightSpeedProducts, shopifyProducts] = await Promise.all([
      (async () => {
        console.log('📦 Fetching LightSpeed data...');
        const data = await fetchLightSpeedData();
        console.log(`✅ Received ${data.length} LightSpeed products`);
        return data;
      })(),
      (async () => {
        console.log('🛍️ Fetching Shopify data...');
        const data = await fetchShopifyData();
        console.log(`✅ Found ${data.length} Shopify products`);
        return data;
      })()
    ]);

    // Optimized SKU comparison using Set with duplicate protection
    const shopifySkus = new Set();
    for (const product of shopifyProducts) {
      if (product.sku) {  // Skip undefined/null/empty SKUs
        shopifySkus.add(product.sku);
      }
    }

    const newProducts = lightSpeedProducts.filter(p => 
      p.PartNumber && !shopifySkus.has(p.PartNumber)
    );

    // Efficient logging with single console.log
    const report = [
      '\n📊 Synchronization Report:',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      `• LightSpeed Products: ${lightSpeedProducts.length}`,
      `• Unique Shopify SKUs: ${shopifySkus.size}`,  // More accurate count
      `• New Products to Create: ${newProducts.length}\n`
    ].join('\n');
    console.log(report);

    if (newProducts.length === 0) {
      console.log('🟢 All products are already synchronized!');
      return;
    }

    // Batch confirmation handling
    // const shouldProceed = await new Promise(resolve => {
    //   process.stdin.resume();
    //   console.log('\n⚠️ WARNING: This will create DRAFT products in Shopify');
    //   process.stdout.write('Proceed with synchronization? (y/N) ');
      
    //   const handler = (data) => {
    //     process.stdin.removeListener('data', handler);
    //     resolve(data.toString().trim().toLowerCase() === 'y');
    //   };
      
    //   process.stdin.once('data', handler);
    // });

    // if (!shouldProceed) {
    //   console.log('🔴 Synchronization canceled');
    //   return;
    // }

    // Optimized sync execution with progress
    console.log('\n🔄 Starting synchronization...');
    const startTime = Date.now();
    
    await syncToShopifyDraft(
      () => Promise.resolve(lightSpeedProducts),
      () => Promise.resolve(shopifyProducts)
    );
    
    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`🟢 Synchronization complete in ${duration}s!`);

  } catch (error) {
    console.error('\n🔴 Critical error during synchronization:');
    console.error(error.stack);
    process.exit(1);
  } finally {
    process.exit();
  }
}
  
// Run the test
runSyncTest();