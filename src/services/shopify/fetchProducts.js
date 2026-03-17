const { GraphQLClient, gql } = require('graphql-request');

const SHOPIFY_API_URL = `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`;
console.log('Request URL:', SHOPIFY_API_URL);
const client = new GraphQLClient(SHOPIFY_API_URL, {
  headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN }
});

const query = gql`
  query getProducts($cursor: String) {
  products(first: 225, after: $cursor) {
    edges {
      node {
        id
        title
        status
        tags
        variants(first: 40) {
          edges {
            node {
              id
              sku
              price
              inventoryQuantity
              inventoryItem {
                inventoryLevels(first: 1) {
                  edges {
                    node {
                      quantities(names: ["available", "committed", "on_hand"]) {
                        name
                        quantity
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const fetchShopifyData = async () => {
  let allProducts = [];
  let hasNextPage = true;
  let cursor = null;

  try {
    while (hasNextPage) {
      let response;
      
      while (true) {
        try {
          response = await client.request(query, { cursor });

          // Extract API cost and availability info
          const throttleStatus = response.extensions?.cost?.throttleStatus;
          if (throttleStatus) {
            const { currentlyAvailable, restoreRate } = throttleStatus;
            
            if (currentlyAvailable < 500) {  // If available points are low, wait before next request
              const waitTime = Math.ceil((1000 * (500 - currentlyAvailable)) / restoreRate); 
              console.warn(`⚠️ Low API points (${currentlyAvailable}). Waiting ${waitTime}ms...`);
              await wait(waitTime);
            }
          }
          
          break; // Exit retry loop if request is successful
        } catch (error) {
          if (error.response?.errors?.[0]?.extensions?.code === "THROTTLED") {
            const throttleStatus = error.response.extensions.cost.throttleStatus;
            const restoreRate = throttleStatus.restoreRate || 200;
            const available = throttleStatus.currentlyAvailable;
            const requested = error.response.extensions.cost.requestedQueryCost;

            const retryAfter = Math.max(((requested - available) / restoreRate) * 1000, 1000); 
            console.warn(`🚨 API Throttled! Retrying in ${retryAfter.toFixed(0)}ms...`);
            await wait(retryAfter);
          } else {
            throw error; // If not a throttle error, rethrow
          }
        }
      }

      // Process response data
      const shopifyData = response.products.edges.flatMap(productEdge =>
        productEdge.node.variants.edges.map(variantEdge => ({
          productId: productEdge.node.id,
          productTitle: productEdge.node.title,
          status: productEdge.node.status,
          tags:productEdge.node.tags,
          variantId: variantEdge.node.id,
          sku: variantEdge.node.sku,
          price: parseFloat(variantEdge.node.price),
          inventory: variantEdge.node.inventoryQuantity ?? 0,
          inventoryDetails: variantEdge.node.inventoryItem?.inventoryLevels?.edges.flatMap(levelEdge =>
            levelEdge.node.quantities.map(quantity => ({
              name: quantity.name,
              quantity: quantity.quantity
            }))
          ) ?? []
        }))
      );

      allProducts = allProducts.concat(shopifyData);

      // Check if there are more pages
      hasNextPage = response.products.pageInfo.hasNextPage;
      cursor = response.products.pageInfo.endCursor;
    }

    return allProducts;
  } catch (error) {
    console.error('Error fetching data from Shopify:', error.message);
    throw error;
  }
};

module.exports = { fetchShopifyData };