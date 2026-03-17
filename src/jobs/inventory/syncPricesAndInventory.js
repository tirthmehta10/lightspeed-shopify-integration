const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { fetchShopifyData } = require('../../services/shopify/fetchProducts');
const { syncToShopify } = require('../../services/shopify/syncPricesInventory');

(async () => {
  try {
    console.log(`🔍 Fetching all products from LightSpeed & Shopify...`);

    // Fetch data from LightSpeed and Shopify simultaneously
    const [lightSpeedData, shopifyData] = await Promise.all([
      fetchLightSpeedData(),
      fetchShopifyData()
    ]);

    console.log(`📦 LightSpeed Products: ${lightSpeedData.length}`);
    console.log(`🛍️ Shopify Products: ${shopifyData.length}`);

    // Filter only active Shopify products
    const activeShopifyData = shopifyData.filter(product =>
      product.status && product.status.toUpperCase() === 'ACTIVE'
    );

    console.log(`🟢 Active Shopify Products: ${activeShopifyData.length}`);

    let mismatches = [];

    // Prepare changes list for syncing
    const changes = activeShopifyData.reduce((acc, shopifyProduct) => {
      const lsProduct = lightSpeedData.find(p => p.PartNumber === shopifyProduct.sku);
      const productChanges = [];

      // Extract Shopify inventory values
      const committed = shopifyProduct.inventoryDetails?.find(q => q.name === "committed")?.quantity || 0;
      const available = shopifyProduct.inventoryDetails?.find(q => q.name === "available")?.quantity || 0;

      // Get LightSpeed available inventory
      const lightSpeedAvailable = lsProduct ? lsProduct.Avail : 0;

      let newShopifyAvailable;

      if (!lsProduct) {
        // SKU exists in Shopify but not in LightSpeed → Set inventory to 0
        if (shopifyProduct.inventory > 0) {
          productChanges.push({
            field: 'inventory',
            variantId: shopifyProduct.variantId,
            sku: shopifyProduct.sku,
            oldValue: shopifyProduct.inventory,
            newValue: 0
          });
        }
      } else {
        if (committed > 0) {
          newShopifyAvailable = lightSpeedAvailable > 0 ? Math.max(lightSpeedAvailable - committed, 0) : 0;
        } else {
          newShopifyAvailable = lightSpeedAvailable;
        }

        // Compare and update inventory if different
        if (newShopifyAvailable !== available) {
          productChanges.push({
            field: 'inventory',
            variantId: shopifyProduct.variantId,
            sku: lsProduct.PartNumber,
            oldValue: available,
            newValue: newShopifyAvailable
          });
        }

        // Determine the correct price
        let newPrice = lsProduct.specialprice3 > 0 ? lsProduct.specialprice3 : lsProduct.CurrentActivePrice;

        // Compare and update price if different
        if (newPrice !== shopifyProduct.price) {
          productChanges.push({
            field: 'price',
            variantId: shopifyProduct.variantId,
            sku: lsProduct.PartNumber,
            oldValue: shopifyProduct.price,
            newValue: newPrice
          });
        }
      }

      if (productChanges.length > 0) {
        mismatches.push(...productChanges);
      }

      return [...acc, ...productChanges];
    }, []);

    // Display mismatched SKUs before syncing
    if (mismatches.length > 0) {
      console.log(`\n❌ Found ${mismatches.length} mismatches before syncing:`);
      mismatches.forEach((mismatch, index) => {
        console.log(`\n${index + 1}. SKU: ${mismatch.sku}`);
        console.log(`   Field: ${mismatch.field}`);
        console.log(`   Shopify Value: ${mismatch.oldValue}`);
        console.log(`   LightSpeed Value: ${mismatch.newValue}`);
        console.log(`   Shopify Variant ID: ${mismatch.variantId}`);
      });
    } else {
      console.log(`\n✅ No mismatches found before syncing!`);
    }

    if (changes.length === 0) {
      console.log(`✅ All active products are already in sync!`);
      return;
    }

    console.log(`\n🔄 Syncing ${changes.length} mismatches to Shopify...`);
    const result = await syncToShopify(changes, shopifyData);

    console.log('✅ Sync Completed:', {
      succeeded: result.succeeded,
      failed: result.failed,
      errorCount: result.errors.length,
      sampleErrors: result.errors.slice(0, 5) // Show up to 5 sample errors if any
    });

    // Fetch Shopify data again after sync
    const updatedShopifyData = await fetchShopifyData();

    let remainingMismatches = [];

    // Re-check mismatches after syncing
    activeShopifyData.forEach((shopifyProduct) => {
      const lsProduct = lightSpeedData.find(p => p.PartNumber === shopifyProduct.sku);
      if (!lsProduct) {
        if (shopifyProduct.inventory > 0) {
          remainingMismatches.push({
            sku: shopifyProduct.sku,
            field: 'inventory',
            shopifyValue: shopifyProduct.inventory,
            lightSpeedValue: 'N/A (missing in LightSpeed)'
          });
        }
      } else {
        if (lsProduct.Avail !== shopifyProduct.inventory) {
          remainingMismatches.push({
            sku: shopifyProduct.sku,
            field: 'inventory',
            shopifyValue: shopifyProduct.inventory,
            lightSpeedValue: lsProduct.Avail
          });
        }
        if (lsProduct.CurrentActivePrice !== shopifyProduct.price) {
          remainingMismatches.push({
            sku: shopifyProduct.sku,
            field: 'price',
            shopifyValue: shopifyProduct.price,
            lightSpeedValue: lsProduct.CurrentActivePrice
          });
        }
      }
    });

    // Display mismatches that still exist after syncing
    if (remainingMismatches.length > 0) {
      console.log(`\n⚠️ Still found ${remainingMismatches.length} mismatches after syncing:`);
      remainingMismatches.forEach((mismatch, index) => {
        console.log(`\n${index + 1}. SKU: ${mismatch.sku}`);
        console.log(`   Field: ${mismatch.field}`);
        console.log(`   Shopify Value: ${mismatch.shopifyValue}`);
        console.log(`   LightSpeed Value: ${mismatch.lightSpeedValue}`);
      });
    } else {
      console.log(`\n✅ All mismatches have been fixed after syncing!`);
    }

  } catch (error) {
    console.error('🚨 Sync failed:', error.message);
  }
})();
