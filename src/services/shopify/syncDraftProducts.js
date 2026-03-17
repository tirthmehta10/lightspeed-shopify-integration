const { GraphQLClient, gql } = require('graphql-request');

const SHOPIFY_API_URL = `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`;
const client = new GraphQLClient(SHOPIFY_API_URL, {
  headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN }
});

/**
 * Adjust inventory levels for a single item
 */
const adjustInventory = async (inventoryItemId, locationId, delta) => {
  if (!inventoryItemId) return;

  const INVENTORY_ADJUST_MUTATION = gql`
    mutation inventoryAdjustQuantities($input: InventoryAdjustQuantitiesInput!) {
      inventoryAdjustQuantities(input: $input) {
        userErrors {
          field
          message
        }
        inventoryAdjustmentGroup {
          createdAt
          changes {
            name
            delta
          }
        }
      }
    }
  `;

  try {
    const response = await client.request(INVENTORY_ADJUST_MUTATION, {
      input: {
        name: "available",
        changes: [{ inventoryItemId, locationId, delta }],
        reason: "correction",
      },
    });

    if (response.inventoryAdjustQuantities.userErrors.length > 0) {
      console.error("❌ Error adjusting inventory:", response.inventoryAdjustQuantities.userErrors);
    } else {
      console.log(`Inventory updated for inventoryItemId: ${inventoryItemId}`);
    }
  } catch (error) {
    console.error("❌ Error updating inventory:", error.message);
  }
};

/**
 * Update cost for a single inventory item
 */
const updateInventoryCost = async (inventoryItemId, cost) => {
  if (!inventoryItemId) return;

  const INVENTORY_ITEM_UPDATE_MUTATION = gql`
    mutation inventoryItemUpdate($id: ID!, $input: InventoryItemInput!) {
      inventoryItemUpdate(id: $id, input: $input) {
        inventoryItem {
          id
          unitCost {
            amount
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  try {
    const response = await client.request(INVENTORY_ITEM_UPDATE_MUTATION, {
      id: inventoryItemId,
      input: { cost }
    });

    if (response.inventoryItemUpdate.userErrors.length > 0) {
      console.error("❌ Error updating cost:", response.inventoryItemUpdate.userErrors);
    } else {
      console.log(`Cost updated for inventoryItemId: ${inventoryItemId} with amount: ${cost}`);
    }
  } catch (error) {
    console.error("❌ Error updating inventory cost:", error.message);
  }
};

/**
 * Fetch inventoryItemId for a product
 */
const getInventoryItemId = async (productId, retries = 3, delay = 2000) => {
  const QUERY_PRODUCT_VARIANTS = gql`
    query getProductVariants($id: ID!) {
      product(id: $id) {
        variants(first: 1) {
          edges {
            node {
              id
              inventoryItem {
                id
              }
            }
          }
        }
      }
    }
  `;

  for (let i = 0; i < retries; i++) {
    try {
      const response = await client.request(QUERY_PRODUCT_VARIANTS, { id: productId });
      const inventoryItemId = response.product?.variants?.edges[0]?.node?.inventoryItem?.id;
      
      if (inventoryItemId) {
        return inventoryItemId;
      }

      await new Promise(resolve => setTimeout(resolve, delay));
    } catch (error) {
      console.error(`❌ Error fetching inventoryItemId for ${productId}:`, error.message);
    }
  }
  return null;
};

/**
 * Syncs products to Shopify in draft mode
 */
const syncToShopifyDraft = async (fetchLightSpeedData, fetchShopifyData) => {
  const productCreateMutation = gql`
    mutation productCreate($product: ProductCreateInput!) {
      productCreate(product: $product) {
        product { id title status }
        userErrors { field message }
      }
    }
  `;

  const productVariantsBulkCreateMutation = gql`
    mutation productVariantsBulkCreate($productId: ID!, $strategy: ProductVariantsBulkCreateStrategy, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkCreate(productId: $productId, strategy: $strategy, variants: $variants) {
        product { id }
        productVariants { id inventoryItem { id } }
        userErrors { field message }
      }
    }
  `;

  try {
    const [lightSpeedData, shopifyData] = await Promise.all([fetchLightSpeedData(), fetchShopifyData()]);
    const shopifySkus = new Set(shopifyData.map(product => product.sku));
    const newProducts = lightSpeedData.filter(product => !shopifySkus.has(product.PartNumber));

    for (const product of newProducts) {
      console.log(`Creating product in draft mode: ${product.Description}`);
      const productCreateResponse = await client.request(productCreateMutation, {
        product: {
          title: product.Description || "Untitled Product",
          vendor: product.SupplierCode || "Unknown Vendor",
          status: "DRAFT",
          tags: ["import-LS-SHOP"],
        }
      });

      if (productCreateResponse.productCreate.userErrors.length > 0) {
        continue;
      }

      const productId = productCreateResponse.productCreate.product.id;
      console.log(`Product created with ID: ${productId}`);

      //Updated to use specialprice3 logic
      const productPrice = product.specialprice3 > 0 ? product.specialprice3 : product.CurrentActivePrice;

      const variantsResponse = await client.request(productVariantsBulkCreateMutation, {
        productId,
        strategy: "REMOVE_STANDALONE_VARIANT",
        variants: [{
          inventoryItem: { sku: product.PartNumber || "UNKNOWN-SKU" },
          price: productPrice,
          barcode: product.UPC || null,
        }],
      });

      if (variantsResponse.productVariantsBulkCreate.userErrors.length > 0) {
        continue;
      }

      console.log(`Variants created for product ID: ${productId}`);
      const inventoryItemId = await getInventoryItemId(productId);
      if (!inventoryItemId) continue;

      await adjustInventory(inventoryItemId, process.env.SHOPIFY_LOCATION_ID, product.Avail || 0);
      await updateInventoryCost(inventoryItemId, product.Cost || 0.0);
    }
  } catch (error) {
    console.error('❌ Error syncing products to Shopify:', error.message);
  }
};

module.exports = { syncToShopifyDraft };