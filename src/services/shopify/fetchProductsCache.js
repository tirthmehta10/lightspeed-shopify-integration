const redis = require('@redis/client');
const { GraphQLClient, gql } = require('graphql-request');
const fs = require('fs');
const path = require('path');

// Initialize Redis client
const client = redis.createClient({ url: 'redis://localhost:6379' });
client.on('error', (err) => console.error('Redis Client Error:', err));
client.connect();

// Shopify API setup
const SHOPIFY_API_URL = `https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`;
const graphqlClient = new GraphQLClient(SHOPIFY_API_URL, {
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

const fetchShopifyDataCache = async () => {
  try {
    const allKeys = await client.keys('*');

    if (allKeys.length > 0) {
      const filteredData = {};
      let activeCount = 0;

      for (const key of allKeys) {
        const value = await client.get(key);
        if (value) {
          try {
            const parsed = JSON.parse(value);

            const inventoryDetails = Array.isArray(parsed.inventoryDetails)
              ? parsed.inventoryDetails
              : Object.entries(parsed.inventoryDetails || {}).map(([name, quantity]) => ({
                name,
                quantity,
              }));

            filteredData[key] = {
              productId: parsed.productId,
              productTitle: parsed.productTitle,
              status: parsed.status,
              tags: parsed.tags,
              variantId: parsed.variantId,
              sku: parsed.sku,
              price: parsed.price,
              inventory: parsed.inventory,
              inventoryDetails,
            };

            if (parsed.status === 'ACTIVE') activeCount++;
          } catch (e) {
            console.error(`❌ Failed to parse or process value for key: ${key}\n`, e);
          }
        } else {
          console.warn(`⚠️ Missing Redis value for key: ${key}`);
        }
      }

       // Save to daily log (one file per day with weekday in name)
       const logsDir = path.join(__dirname, '..', '..','..', 'logs/cache');
       if (!fs.existsSync(logsDir)) {
         fs.mkdirSync(logsDir, { recursive: true });
       }
 
       const now = new Date();
       const formatter = new Intl.DateTimeFormat('en-US', {
         timeZone: 'America/Boise',
         weekday: 'short',
         year: 'numeric',
         month: 'short',
         day: '2-digit'
       });
 
       const parts = formatter.formatToParts(now).reduce((acc, part) => {
         acc[part.type] = part.value;
         return acc;
       }, {});
 
       const boiseTimestamp = `${parts.weekday}-${parts.year}-${parts.month}-${parts.day}`;
 
       // Cleanup old logs (keep only today's)
       const existingFiles = fs.readdirSync(logsDir);
       for (const file of existingFiles) {
         if (!file.includes(boiseTimestamp) && file.startsWith('redis-') && file.endsWith('.json')) {
           fs.unlinkSync(path.join(logsDir, file));
         }
       }
 
       const filePath = path.join(logsDir, `redis-${boiseTimestamp}.json`);
       fs.writeFileSync(filePath, JSON.stringify(filteredData, null, 2), 'utf-8');
 
       return filteredData;
     }

    // No cache found - fetch from Shopify
    //console.log('🚀 No cache found. Fetching from Shopify API...');
    let hasNextPage = true;
    let cursor = null;
    let productCount = 0;
    let activeCount = 0;

    while (hasNextPage) {
      let response;

      while (true) {
        try {
          response = await graphqlClient.request(query, { cursor });

          const throttle = response.extensions?.cost?.throttleStatus;
          if (throttle && throttle.currentlyAvailable < 500) {
            const waitTime = Math.ceil((1000 * (500 - throttle.currentlyAvailable)) / throttle.restoreRate);
            console.warn(`⚠️ Waiting ${waitTime}ms due to API limits...`);
            await wait(waitTime);
          }

          break;
        } catch (error) {
          if (error.response?.errors?.[0]?.extensions?.code === 'THROTTLED') {
            const throttle = error.response.extensions.cost.throttleStatus;
            const waitMs = Math.max(((error.response.extensions.cost.requestedQueryCost - throttle.currentlyAvailable) / throttle.restoreRate) * 1000, 1000);
            console.warn(`🚨 API Throttled! Retrying in ${waitMs.toFixed(0)}ms...`);
            await wait(waitMs);
          } else {
            throw error;
          }
        }
      }

      const pipeline = client.multi();

      for (const productEdge of response.products.edges) {
        const product = productEdge.node;

        for (const variantEdge of product.variants.edges) {
          const variant = variantEdge.node;

          const variantData = {
            productId: product.id,
            productTitle: product.title,
            status: product.status,
            tags: product.tags,
            variantId: variant.id,
            sku: variant.sku,
            price: parseFloat(variant.price),
            inventory: variant.inventoryQuantity ?? 0,
            inventoryDetails:
              variant.inventoryItem?.inventoryLevels?.edges.flatMap(levelEdge =>
                levelEdge.node.quantities.map(q => ({
                  name: q.name,
                  quantity: q.quantity,
                }))
              ) ?? [],
          };

          const key = variant.sku && variant.sku !== ''
            ? variant.sku
            : `variant_${variant.id.replace(/[^a-zA-Z0-9-_]/g, '_')}`;
          pipeline.set(key, JSON.stringify(variantData), { EX: 86400 });

          productCount++;
          if (product.status === 'ACTIVE') activeCount++;
        }
      }

      await pipeline.exec();

      hasNextPage = response.products.pageInfo.hasNextPage;
      cursor = response.products.pageInfo.endCursor;
    }

    //console.log(`✅ Done caching! Total Variants Cached: ${productCount}`);
    //console.log(`🟢 Total ACTIVE Variants Cached: ${activeCount}`);

    return { productCount, activeCount };
  } catch (error) {
    console.error('❌ Error:', error.message);
    throw error;
  }
};

module.exports = { fetchShopifyDataCache };
