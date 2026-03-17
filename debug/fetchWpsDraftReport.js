const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { fetchLightSpeedData } = require('../src/services/lightspeed/fetchProducts');
const { fetchShopifyDataCache } = require('../src/services/shopify/fetchProductsCache');
const { createClient } = require('@redis/client');

// Initialize Redis client
const redisClient = createClient({ url: 'redis://localhost:6379' });
redisClient.on('error', (err) => console.error('Redis Client Error:', err));

const generateLightSpeedInventoryReport = async () => {
  try {
    // Connect to Redis
    await redisClient.connect();
    console.log(`🔍 Checking Redis cache status...`);

    // Check if Redis needs population
    const initialKeys = await redisClient.keys('*');
    if (initialKeys.length === 0) {
      console.log('🔄 Redis cache empty - fetching from Shopify first...');
      await fetchShopifyDataCache();
    }

    console.log('🔄 Fetching LightSpeed data...');
    const lightSpeedData = await fetchLightSpeedData();

    console.log('🔄 Filtering LightSpeed products with inventory > 0...');
    const filteredLightSpeedProducts = lightSpeedData.filter(
      (product) => product.Avail >= 0 && product.SupplierCode === 'WP'
    );

    console.log(`✅ Found ${filteredLightSpeedProducts.length} products in LightSpeed matching the criteria.`);

    const results = [];
    let draftCount = 0;

    console.log('🔄 Checking Shopify cache for matching SKUs in DRAFT mode...');
    for (const product of filteredLightSpeedProducts) {
      const sku = product.PartNumber?.trim();
      if (!sku) continue;

      const cachedData = await redisClient.get(sku);
      if (cachedData) {
        try {
          const shopifyProduct = JSON.parse(cachedData);
          if (shopifyProduct.status === 'DRAFT') {
            results.push({
              lightSpeed: {
                sku: product.PartNumber,
                description: product.Description,
                inventory: product.Avail,
                supplierCode: product.SupplierCode,
              },
              shopify: {
                productId: shopifyProduct.productId,
                productTitle: shopifyProduct.productTitle,
                status: shopifyProduct.status,
                price: shopifyProduct.price,
                tags: shopifyProduct.tags,
              },
            });
            draftCount++;
          }
        } catch (err) {
          console.error(`❌ Failed to parse Shopify cache data for SKU: ${sku}`, err.message);
        }
      }
    }

    console.log(`✅ Found ${draftCount} products in DRAFT mode in Shopify.`);

    // Save all matching SKUs to a JSON file
    const allSkus = results.map((item) => item.lightSpeed.sku);
    const outputPath = path.join(__dirname, 'all_matching_skus1.json');
    fs.writeFileSync(outputPath, JSON.stringify(allSkus, null, 2));
    console.log(`📋 All matching SKUs saved to ${outputPath}`);

    // Optionally, print all SKUs (be careful with large output)
    // console.log(`📋 Matching SKUs:\n${allSkus.join('\n')}`);

    // Return the results for use in another test file
    return results;
  } catch (error) {
    console.error('❌ Error:', error.message);
    return [];
  } finally {
    // Disconnect Redis
    await redisClient.disconnect();
    console.log('🚫 Redis connection closed.');
  }
};

// Export the function for use in other test files
module.exports = { generateLightSpeedInventoryReport };

// Run the function if executed directly
if (require.main === module) {
  generateLightSpeedInventoryReport().then((results) => {
    console.log(`✅ Total SKUs processed: ${results.length}`);
  });
}