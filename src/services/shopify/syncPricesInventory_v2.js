// //working code with parallization syncToShopify

// const { GraphQLClient, gql } = require('graphql-request');

// // Initialize Shopify client
// const shopifyClient = new GraphQLClient(
//   `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`,
//   {
//     headers: {
//       'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN,
//       'Content-Type': 'application/json'
//     }
//   }
// );

// // GraphQL Mutations
// const PRICE_UPDATE_MUTATION = gql`
//   mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
//     productVariantsBulkUpdate(productId: $productId, variants: $variants) {
//       product {
//         id
//         title
//       }
//       productVariants {
//         id
//         price
//       }
//       userErrors {
//         field
//         message
//       }
//     }
//   }
// `;

// const INVENTORY_ADJUST_MUTATION = gql`
//   mutation inventoryAdjustQuantities($input: InventoryAdjustQuantitiesInput!) {
//     inventoryAdjustQuantities(input: $input) {
//       userErrors {
//         field
//         message
//       }
//       inventoryAdjustmentGroup {
//         createdAt
//         reason
//         referenceDocumentUri
//         changes {
//           name
//           delta
//         }
//       }
//     }
//   }
// `;

// // Helper to get inventory item IDs
// async function getBulkInventoryItemIds(variantIds) {
//   const query = gql`
//     query getBulkInventoryItems($ids: [ID!]!) {
//       nodes(ids: $ids) {
//         ... on ProductVariant {
//           id
//           inventoryItem {
//             id
//           }
//         }
//       }
//     }
//   `;
  
//   const response = await shopifyClient.request(query, { ids: variantIds });
//   return response.nodes
//     .filter(node => node?.inventoryItem)
//     .map(node => node.inventoryItem.id);
// }

// // Main sync function
// const syncToShopify = async (changes, shopifyData) => {
//   const results = {
//     succeeded: 0,
//     failed: 0,
//     errors: []
//   };

//   try {
//     // Separate changes by type
//     const priceChanges = changes.filter(c => c.field === 'price');
//     const inventoryChanges = changes.filter(c => c.field === 'inventory');

//     const pricePromises = [];
//     const inventoryPromises = [];

//     // Process price updates
//     if (priceChanges.length > 0) {
//       const priceGroups = priceChanges.reduce((acc, change) => {
//         const product = shopifyData.find(p => p.variantId === change.variantId);
//         if (!product) return acc;

//         const key = product.productId;
//         acc[key] = acc[key] || [];
//         acc[key].push({
//           id: change.variantId,
//           price: change.newValue.toString()
//         });
//         return acc;
//       }, {});

//       for (const [productId, variants] of Object.entries(priceGroups)) {
//         const promise = shopifyClient.request(PRICE_UPDATE_MUTATION, {
//           productId,
//           variants
//         }).then(response => {
//           results.succeeded += variants.length - (response.productVariantsBulkUpdate.userErrors?.length || 0);
//           results.failed += response.productVariantsBulkUpdate.userErrors?.length || 0;
//           results.errors.push(...(response.productVariantsBulkUpdate.userErrors || []));
//         }).catch(error => {
//           results.failed += variants.length;
//           results.errors.push({
//             message: error.message,
//             variantIds: variants.map(v => v.id)
//           });
//         });

//         pricePromises.push(promise);
//       }
//     }

//     // Process inventory updates
//     if (inventoryChanges.length > 0) {
//       const promise = getBulkInventoryItemIds(inventoryChanges.map(c => c.variantId)).then(inventoryItemIds => {
//         const inventoryInput = {
//           reason: "correction",
//           name: "available",
//           referenceDocumentUri: `app:${process.env.APP_NAME}:batch-${Date.now()}`,
//           changes: inventoryChanges.map((change, index) => ({
//             inventoryItemId: inventoryItemIds[index],
//             locationId: process.env.SHOPIFY_LOCATION_ID,
//             delta: change.newValue - change.oldValue
//           }))
//         };

//         return shopifyClient.request(INVENTORY_ADJUST_MUTATION, {
//           input: inventoryInput
//         }).then(response => {
//           results.succeeded += inventoryChanges.length - (response.inventoryAdjustQuantities.userErrors?.length || 0);
//           results.failed += response.inventoryAdjustQuantities.userErrors?.length || 0;
//           results.errors.push(...(response.inventoryAdjustQuantities.userErrors || []));
//         }).catch(error => {
//           results.failed += inventoryChanges.length;
//           results.errors.push({
//             message: error.message,
//             changes: inventoryChanges
//           });
//         });
//       });

//       inventoryPromises.push(promise);
//     }

//     // Wait for all promises to finish
//     await Promise.all([...pricePromises, ...inventoryPromises]);

//     return results;
//   } catch (error) {
//     console.error('Sync error:', error.response?.errors || error.message);
//     throw error;
//   }
// };

// module.exports = { syncToShopify };
