const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const { fetchShopifyData } = require('../../services/shopify/fetchProducts');
const { GraphQLClient, gql } = require('graphql-request');

// Shopify GraphQL API setup
const SHOPIFY_API_URL = `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`;
const graphqlClient = new GraphQLClient(SHOPIFY_API_URL, {
  headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN }
});

// GraphQL mutation to delete a product
const DELETE_PRODUCT_MUTATION = gql`
  mutation productDelete($id: ID!) {
    productDelete(input: { id: $id }) {
      deletedProductId
      userErrors {
        field
        message
      }
    }
  }
`;

const findAndHandleDuplicateDraftSKUs = async () => {
  try {
    console.log('🔄 Fetching Shopify product data...');
    const allVariants = await fetchShopifyData();

    // Group by SKU
    const skuMap = new Map();

    for (const variant of allVariants) {
      if (!variant.sku) continue;

      if (!skuMap.has(variant.sku)) {
        skuMap.set(variant.sku, []);
      }
      skuMap.get(variant.sku).push(variant);
    }

    // Filter for SKUs with duplicates
    const duplicateDrafts = [];

    for (const [sku, entries] of skuMap.entries()) {
      if (entries.length > 1) {
        const activeProducts = entries.filter(entry => entry.status === 'ACTIVE');
        const draftProducts = entries.filter(entry => entry.status === 'DRAFT');
        const archivedProducts = entries.filter(entry => entry.status === 'ARCHIVED');

        // If there is at least one ACTIVE product, delete all DRAFT products
        if (activeProducts.length > 0 && draftProducts.length > 0) {
          for (const draft of draftProducts) {
            console.log(`🗑️ Deleting DRAFT product with ID: ${draft.productId} (SKU: ${sku})`);
            const response = await graphqlClient.request(DELETE_PRODUCT_MUTATION, { id: draft.productId });
            if (response.productDelete.userErrors.length > 0) {
              console.error(`❌ Failed to delete product ID: ${draft.productId}`, response.productDelete.userErrors);
            } else {
              console.log(`✅ Successfully deleted DRAFT product ID: ${response.productDelete.deletedProductId}`);
            }
          }
        }

        // If there are multiple DRAFT products and no ACTIVE product, delete all but one DRAFT product
        if (activeProducts.length === 0 && draftProducts.length > 1) {
          // Keep the first DRAFT product and delete the rest
          const [keepDraft, ...deleteDrafts] = draftProducts;
          console.log(`🛑 Keeping one DRAFT product with ID: ${keepDraft.productId} (SKU: ${sku})`);
          for (const draft of deleteDrafts) {
            console.log(`🗑️ Deleting extra DRAFT product with ID: ${draft.productId} (SKU: ${sku})`);
            const response = await graphqlClient.request(DELETE_PRODUCT_MUTATION, { id: draft.productId });
            if (response.productDelete.userErrors.length > 0) {
              console.error(`❌ Failed to delete product ID: ${draft.productId}`, response.productDelete.userErrors);
            } else {
              console.log(`✅ Successfully deleted extra DRAFT product ID: ${response.productDelete.deletedProductId}`);
            }
          }
        }

        // If there are ARCHIVED products and DRAFT products, delete all DRAFT products
        if (archivedProducts.length > 0 && draftProducts.length > 0) {
          for (const draft of draftProducts) {
            console.log(`🗑️ Deleting DRAFT product with ID: ${draft.productId} (SKU: ${sku})`);
            const response = await graphqlClient.request(DELETE_PRODUCT_MUTATION, { id: draft.productId });
            if (response.productDelete.userErrors.length > 0) {
              console.error(`❌ Failed to delete product ID: ${draft.productId}`, response.productDelete.userErrors);
            } else {
              console.log(`✅ Successfully deleted DRAFT product ID: ${response.productDelete.deletedProductId}`);
            }
          }
        }

        // Add to duplicateDrafts for logging purposes
        duplicateDrafts.push({
          sku,
          variants: entries.map(entry => ({
            productId: entry.productId,
            productTitle: entry.productTitle,
            status: entry.status,
            variantId: entry.variantId,
            price: entry.price,
            inventory: entry.inventory
          }))
        });
      }
    }

    // Write to JSON file
    fs.writeFileSync('duplicate_draft_skus.json', JSON.stringify(duplicateDrafts, null, 2));
    console.log(`✅ Processed ${duplicateDrafts.length} duplicate SKUs. Details saved to duplicate_draft_skus.json`);

  } catch (err) {
    console.error('❌ Error:', err.message);
  }
};

findAndHandleDuplicateDraftSKUs();