const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { fetchShopifyData } = require('../../services/shopify/fetchProducts');
const { GraphQLClient, gql } = require('graphql-request');

const SHOPIFY_API_URL = `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`;
const client = new GraphQLClient(SHOPIFY_API_URL, {
  headers: {
    'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN,
    'Content-Type': 'application/json',
  },
});

const updateProductToDraft = async (productId, currentTags) => {
  const newTags = currentTags.includes('Polaris-Off') ? currentTags : [...currentTags, 'Polaris-Off'];

  const mutation = gql`
    mutation updateProduct($input: ProductInput!) {
      productUpdate(input: $input) {
        product {
          id
          status
          tags
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const variables = {
    input: {
      id: productId,
      status: 'DRAFT',
      tags: newTags,
    },
  };

  try {
    const response = await client.request(mutation, variables);
    const errors = response.productUpdate.userErrors;
    if (errors.length) {
      console.error('❌ Error updating product:', errors);
      return false;
    }
    return true;
  } catch (err) {
    console.error('❌ GraphQL error:', err.message);
    return false;
  }
};

const checkAndUpdatePoSkus = async () => {
  try {
    console.log('🔄 Fetching LightSpeed data...');
    const lightSpeedProducts = await fetchLightSpeedData();

    const poSkusSet = new Set(
      lightSpeedProducts
        .filter(item => item?.SupplierCode?.toUpperCase() === 'PO')
        .map(item => item.PartNumber?.trim())
        .filter(Boolean)
    );

    console.log(`📦 Found ${poSkusSet.size} SKUs in LightSpeed with SupplierCode 'PO'`);

    console.log('🔄 Fetching Shopify data...');
    const shopifyVariants = await fetchShopifyData();

    const matchingVariants = shopifyVariants.filter(variant =>
      variant.status === 'ACTIVE' &&
      variant.sku &&
      poSkusSet.has(variant.sku.trim())
    );

    const matchingSkus = matchingVariants.map(v => v.sku);
    const outputPath = path.join(__dirname, 'matchingPoSkus.json');
    fs.writeFileSync(outputPath, JSON.stringify(matchingSkus, null, 2));
    console.log(`📝 Saved matching SKUs to ${outputPath}`);

    const uniqueProductMap = new Map();
    matchingVariants.forEach(variant => {
      if (!uniqueProductMap.has(variant.productId)) {
        uniqueProductMap.set(variant.productId, {
          productId: variant.productId,
          tags: variant.tags,
          sku: variant.sku,
        });
      }
    });

    let updatedCount = 0;
    let skippedCount = 0;

    for (const { productId, tags, sku } of uniqueProductMap.values()) {
      const success = await updateProductToDraft(productId, tags);
      if (success) {
        updatedCount++;
        console.log(`✅ Updated product ${sku} to DRAFT with tag "Polaris-Off"`);
      } else {
        skippedCount++;
        console.log(`⏭️ Skipped product ${sku} (already draft or failed)`);
      }
    }

    console.log(`\n📊 Summary:`);
    console.log(`✔️ Total updated to DRAFT: ${updatedCount}`);
    console.log(`➖ Skipped or already DRAFT: ${skippedCount}`);
    console.log(`📝 Total SKUs saved in matchingPoSkus.json: ${matchingSkus.length}`);
  } catch (error) {
    console.error('❌ Error processing SKUs:', error.message);
  }
};

checkAndUpdatePoSkus();
