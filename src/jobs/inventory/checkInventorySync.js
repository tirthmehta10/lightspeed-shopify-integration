const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { fetchShopifyData } = require('../../services/shopify/fetchProducts');
const { compareData } = require('../../utils/compareData');

(async () => {
  try {
    console.log('🔍 Checking inventory sync...');

    // Fetch data from both sources
    const lightSpeedData = await fetchLightSpeedData();
    const shopifyData = await fetchShopifyData();

    console.log(`📦 LightSpeed Products Fetched: ${lightSpeedData.length}`);
    console.log(`🛍️ Shopify Products Fetched: ${shopifyData.length}`);

    // Filter only active Shopify products
    const activeShopifyData = shopifyData.filter(product => 
      product.status && product.status.toUpperCase() === 'ACTIVE'
    );

    console.log(`🟢 Active Shopify Products: ${activeShopifyData.length}`);

    // Create a Set of LightSpeed SKUs for quick lookup
    const lightSpeedSkus = new Set(lightSpeedData.map(product => product.PartNumber));

    // Find inventory mismatches
    const mismatches = compareData(lightSpeedData, activeShopifyData)
      .filter(change => change.field === 'inventory');

    // Find active Shopify SKUs that are missing in LightSpeed AND have inventory > 0
    const missingInLightSpeed = activeShopifyData.filter(product => 
      !lightSpeedSkus.has(product.sku) && product.inventory > 0
    );

    // Display inventory mismatches
    if (mismatches.length > 0) {
      console.log(`\n❌ Found ${mismatches.length} inventory mismatches:`);
      mismatches.forEach((mismatch, index) => {
        console.log(`\n${index + 1}. SKU: ${mismatch.sku}`);
        console.log(`   LightSpeed Inventory: ${mismatch.newValue}`);
        console.log(`   Shopify Inventory: ${mismatch.oldValue}`);
        console.log(`   Shopify Variant ID: ${mismatch.variantId}`);
      });
    } else {
      console.log('\n✅ All inventory levels are in sync!');
    }

    // Display SKUs active in Shopify but missing in LightSpeed AND have inventory > 0
    if (missingInLightSpeed.length > 0) {
      console.log(`\n🟡 Found ${missingInLightSpeed.length} SKUs active in Shopify, missing in LightSpeed, and have inventory > 0:`);
      missingInLightSpeed.forEach((product, index) => {
        console.log(`\n${index + 1}. SKU: ${product.sku}`);
        console.log(`   Shopify Product Title: ${product.title}`);
        console.log(`   Shopify Variant ID: ${product.variantId}`);
        console.log(`   Shopify Inventory: ${product.inventory}`);
      });
    } else {
      console.log('\n✅ No Shopify SKUs with inventory > 0 are missing in LightSpeed.');
    }

  } catch (error) {
    console.error('🚨 Error during inventory check:', error.message);
  }
})();
