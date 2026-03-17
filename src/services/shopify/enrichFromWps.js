const { GraphQLClient, gql } = require('graphql-request');
const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
require('dotenv').config();

// Using 2025-01 API version
const SHOPIFY_API_URL = `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`;
const client = new GraphQLClient(SHOPIFY_API_URL, {
  headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN },
});

// GraphQL Queries and Mutations
const GET_PRODUCT_BY_SKU = gql`
  query getProductBySku($query: String!) {
    products(first: 1, query: $query) {
      edges {
        node {
          id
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
    }
  }
`;

const UPDATE_PRODUCT_MUTATION = gql`
  mutation productUpdate($input: ProductInput!) {
    productUpdate(input: $input) {
      product {
        id
        title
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
        changes {
          name
          delta
        }
      }
    }
  }
`;

const VARIANTS_BULK_UPDATE = gql`
  mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { 
        id 
      }
      userErrors { 
        field 
        message 
      }
    }
  }
`;

const STAGED_UPLOADS_CREATE = gql`
  mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets {
        url
        resourceUrl
        parameters {
          name
          value
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRODUCT_IMAGE_CREATE = gql`
  mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
    productCreateMedia(productId: $productId, media: $media) {
      media {
        ... on MediaImage {
          image {
            url
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// Sales channel publishing queries
const GET_PUBLICATIONS_QUERY = gql`
  query {
    publications(first: 10) {
      edges {
        node {
          id
          name
        }
      }
    }
  }
`;

// FIXED: Removed invalid 'id' field from response
const PUBLISH_TO_CHANNELS_MUTATION = gql`
  mutation publishablePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors {
        field
        message
      }
    }
  }
`;

// Helper function for inventory adjustment
const adjustInventory = async (inventoryItemId, locationId, delta) => {
  if (!inventoryItemId) return;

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
      console.log(`✅ Inventory updated for inventoryItemId: ${inventoryItemId}`);
    }
  } catch (error) {
    console.error("❌ Error updating inventory:", error.message);
  }
};

// Helper to publish product to all sales channels
const publishToAllChannels = async (productId) => {
  try {
    console.log("📡 Publishing to all sales channels...");
    
    // Get all publications (sales channels)
    const publicationsRes = await client.request(GET_PUBLICATIONS_QUERY);
    const publications = publicationsRes.publications?.edges || [];
    
    if (publications.length === 0) {
      console.log("⚠️ No sales channels found for publishing");
      return;
    }
    
    console.log(`➡️ Found ${publications.length} sales channels`);
    
    const input = publications.map(pub => ({
      publicationId: pub.node.id
    }));
    
    const publishResult = await client.request(PUBLISH_TO_CHANNELS_MUTATION, {
      id: productId,
      input
    });
    
    // Check for errors in publishing
    if (publishResult.publishablePublish.userErrors?.length > 0) {
      console.error("❌ Publishing errors:", publishResult.publishablePublish.userErrors);
    } else {
      console.log("✅ Published to all sales channels");
    }
  } catch (error) {
    console.error("❌ Error publishing to sales channels:", error.message);
    if (error.response?.errors) {
      console.error("GraphQL errors:", error.response.errors);
    }
  }
};

async function syncWpsToShopify(item, processedImages) {
  try {
    console.log(`\n🔄 Syncing product ${item.sku} to Shopify...`);

    // 1. Get Product ID by SKU
    const response = await client.request(GET_PRODUCT_BY_SKU, {
      query: `sku:${item.sku}`,
    });

    const product = response.products?.edges[0]?.node;
    if (!product) {
      console.error(`❌ Product not found for SKU: ${item.sku}`);
      return;
    }

    const productId = product.id;

    // 2. Format features as bullet points
    const features = item.products?.data?.[0]?.features?.data || [];
    const rawFeaturesHtml = features.length
      ? `<div class="product-features">
         <ul>${features.map(f => `<li>${f.name}</li>`).join('')}</ul>
       </div>`
      : `<div class="product-description">${item.name}</div>`;
    const featuresHtml = item.bodyHtml || rawFeaturesHtml;

    // 3. Update Product Details - SET TO ACTIVE
    console.log(`📝 Updating product details (Status: ACTIVE)...`);
    await client.request(UPDATE_PRODUCT_MUTATION, {
      input: {
        id: productId,
        title: `${item.brand?.data?.name ? item.brand.data.name + ' ' : ''}${item.name} - ${item.sku}`,
        descriptionHtml: featuresHtml,
        vendor: item.brand?.data?.name || '',
        productType: item.product_type,
        tags: [item.brand?.data?.name].filter(Boolean),
        status: 'ACTIVE'  // SET TO ACTIVE
      }
    });

    // 4. Publish to all sales channels
    await publishToAllChannels(productId);

    // 5. Update Variant using bulk update
    const variantId = product.variants.edges[0]?.node?.id;
    if (variantId) {
      console.log(`💰 Updating pricing...`);
      
      await client.request(VARIANTS_BULK_UPDATE, {
        productId: productId,
        variants: [{
          id: variantId,
          price: item.list_price.toString(),
          compareAtPrice: item.list_price.toString(),
          inventoryItem: {
            cost: item.standard_dealer_price.toString()
          },
          barcode: item.upc || ''
        }]
      });
    }

    // 6. Update Inventory
    const inventoryItemId = product.variants.edges[0]?.node?.inventoryItem?.id;
    if (inventoryItemId) {
      const quantity = parseInt(item.inventory?.data?.id_warehouse || 0, 10);
      console.log(`📦 Updating inventory quantity to ${quantity}...`);
      await adjustInventory(
        inventoryItemId,
        process.env.SHOPIFY_LOCATION_ID,
        quantity
      );
    }

    // 7. Upload Images
    if (processedImages && processedImages.length > 0) {
      console.log(`🖼️ Uploading ${processedImages.length} images...`);
      
      for (const imagePath of processedImages) {
        try {
          if (!fs.existsSync(imagePath)) {
            console.error(`❌ Image not found: ${imagePath}`);
            continue;
          }

          const filename = path.basename(imagePath);
          const stats = fs.statSync(imagePath);
          const fileSize = stats.size;
          
          // Create staged upload target
          const stageResponse = await client.request(STAGED_UPLOADS_CREATE, {
            input: [{
              filename: filename,
              mimeType: 'image/jpeg',
              resource: 'IMAGE',
              httpMethod: 'POST',
              fileSize: fileSize.toString()
            }]
          });

          const stagedTarget = stageResponse.stagedUploadsCreate.stagedTargets[0];
          if (!stagedTarget) {
            throw new Error('No staged upload target received');
          }

          // Prepare form data
          const form = new FormData();
          stagedTarget.parameters.forEach(({ name, value }) => {
            form.append(name, value);
          });
          form.append('file', fs.createReadStream(imagePath), {
            filename: filename,
            contentType: 'image/jpeg'
          });

          // Upload file
          await axios.post(stagedTarget.url, form, {
            headers: form.getHeaders(),
            maxContentLength: Infinity,
            maxBodyLength: Infinity
          });

          // Attach image to product
          const mediaResponse = await client.request(PRODUCT_IMAGE_CREATE, {
            productId: productId,
            media: [{
              alt: `${item.name} - ${filename.replace('.jpg', '')}`,
              mediaContentType: 'IMAGE',
              originalSource: stagedTarget.resourceUrl
            }]
          });

          if (mediaResponse.productCreateMedia.userErrors?.length > 0) {
            console.error("❌ Media creation errors:", mediaResponse.productCreateMedia.userErrors);
          } else {
            console.log(`✅ Uploaded and attached: ${filename}`);
          }
        } catch (error) {
          console.error(`❌ Failed to upload ${path.basename(imagePath)}: ${error.message}`);
          if (error.response?.data) {
            console.error('Error details:', error.response.data);
          }
        }
      }
    }

    console.log(`✅ Successfully published ${item.sku} to all sales channels`);
  } catch (error) {
    console.error(`❌ Error syncing ${item.sku} to Shopify:`, error.message);
    if (error.response?.errors) {
      console.error('GraphQL errors:', error.response.errors);
    }
  }
}

module.exports = { syncWpsToShopify };