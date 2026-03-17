//syncToShopify for more than 25o request at a time.
const { GraphQLClient, gql } = require('graphql-request');

// Initialize Shopify client
const shopifyClient = new GraphQLClient(
  `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`,
  {
    headers: {
      'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN,
      'Content-Type': 'application/json'
    }
  }
);

// GraphQL Mutations
const PRICE_UPDATE_MUTATION = gql`
  mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      product {
        id
        title
      }
      productVariants {
        id
        price
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const INVENTORY_ADJUST_MUTATION = gql`
  mutation inventoryAdjustQuantities($input: InventoryAdjustQuantitiesInput!) {
    inventoryAdjustQuantities(input: $input) {
      userErrors {
        field
        message
      }
      inventoryAdjustmentGroup {
        createdAt
        reason
        referenceDocumentUri
        changes {
          name
          delta
        }
      }
    }
  }
`;

// Utility function to split arrays into chunks
function chunkArray(array, chunkSize) {
  const chunks = [];
  for (let i = 0; i < array.length; i += chunkSize) {
    chunks.push(array.slice(i, i + chunkSize));
  }
  return chunks;
}

// Helper to get inventory item IDs with batching
async function getBulkInventoryItemIds(variantIds) {
  const query = gql`
    query getBulkInventoryItems($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          inventoryItem {
            id
          }
        }
      }
    }
  `;

  const batches = chunkArray(variantIds, 250);
  const allNodes = [];

  for (const batch of batches) {
    const response = await shopifyClient.request(query, { ids: batch });
    allNodes.push(...response.nodes);
  }

  return allNodes
    .filter(node => node?.inventoryItem)
    .map(node => node.inventoryItem.id);
}

// Main sync function
const syncToShopify = async (changes, shopifyData) => {
  const results = {
    succeeded: 0,
    failed: 0,
    errors: []
  };

  try {
    // Separate changes by type
    const priceChanges = changes.filter(c => c.field === 'price');
    const inventoryChanges = changes.filter(c => c.field === 'inventory');

    // Process price updates
    if (priceChanges.length > 0) {
      const priceGroups = priceChanges.reduce((acc, change) => {
        const product = shopifyData.find(p => p.variantId === change.variantId);
        if (!product) return acc;

        const key = product.productId;
        acc[key] = acc[key] || [];
        acc[key].push({
          id: change.variantId,
          price: change.newValue.toString()
        });
        return acc;
      }, {});

      for (const [productId, variants] of Object.entries(priceGroups)) {
        try {
          // Split variants into batches of 250
          const variantBatches = chunkArray(variants, 250);
          
          for (const batch of variantBatches) {
            const response = await shopifyClient.request(PRICE_UPDATE_MUTATION, {
              productId,
              variants: batch
            });

            const batchSucceeded = batch.length - (response.productVariantsBulkUpdate.userErrors?.length || 0);
            const batchFailed = response.productVariantsBulkUpdate.userErrors?.length || 0;
            
            results.succeeded += batchSucceeded;
            results.failed += batchFailed;
            
            if (batchFailed > 0) {
              results.errors.push(...response.productVariantsBulkUpdate.userErrors.map(err => ({
                ...err,
                variantIds: batch.map(v => v.id)
              })));
            }
          }
        } catch (error) {
          results.failed += variants.length;
          results.errors.push({
            message: error.message,
            variantIds: variants.map(v => v.id)
          });
        }
      }
    }

    // Process inventory updates with batching
    if (inventoryChanges.length > 0) {
      try {
        const variantIds = inventoryChanges.map(c => c.variantId);
        const inventoryItemIds = await getBulkInventoryItemIds(variantIds);

        // Create batches of inventory changes
        const inventoryBatches = chunkArray(inventoryChanges, 250);
        
        for (const batch of inventoryBatches) {
          const batchChanges = batch.map((change) => {
            const itemIndex = inventoryChanges.indexOf(change);
            return {
              inventoryItemId: inventoryItemIds[itemIndex],
              locationId: process.env.SHOPIFY_LOCATION_ID,
              delta: change.newValue - change.oldValue,
              _change: change
            };
          }).filter(c => c.inventoryItemId);

          if (batchChanges.length === 0) continue;

          const input = {
            reason: "correction",
            name: "available",
            referenceDocumentUri: `app:${process.env.APP_NAME}:batch-${Date.now()}`,
            changes: batchChanges.map(({ inventoryItemId, locationId, delta }) => ({
              inventoryItemId,
              locationId,
              delta
            }))
          };

          const response = await shopifyClient.request(INVENTORY_ADJUST_MUTATION, {
            input
          });

          const batchSucceeded = batchChanges.length - (response.inventoryAdjustQuantities?.userErrors?.length || 0);
          const batchFailed = response.inventoryAdjustQuantities?.userErrors?.length || 0;

          results.succeeded += batchSucceeded;
          results.failed += batchFailed;

          if (batchFailed > 0) {
            results.errors.push(...response.inventoryAdjustQuantities.userErrors.map(err => ({
              ...err,
              variantIds: batchChanges.map(c => c._change.variantId)
            })));
          }
        }
      } catch (error) {
        results.failed += inventoryChanges.length;
        results.errors.push({
          message: error.message,
          changes: inventoryChanges
        });
      }
    }

    return results;
  } catch (error) {
    console.error('Sync error:', error.response?.errors || error.message);
    throw error;
  }
};

module.exports = { syncToShopify };