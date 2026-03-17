require('dotenv').config({ path: '../.env' });
const axios = require('axios');

const WPS_API_TOKEN = process.env.WPS_API_TOKEN;
const BASE_URL = 'https://api.wps-inc.com/items';
const MAX_RETRIES = 3;
const PAGE_SIZE = 10000;
const BATCH_SIZE = 500;

if (!WPS_API_TOKEN) {
  console.error('❌ WPS_API_TOKEN is not defined.');
  process.exit(1);
}

const delay = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * Fetches WPS product details for given SKUs using pagination and retry logic.
 * @param {string[]} skus - List of SKUs to query.
 * @returns {Promise<Object[]>} - Array of WPS item objects.
 */
const fetchWPSDetailsBySkus = async (skus = []) => {
  if (!skus.length) {
    console.warn('⚠️ No SKUs provided.');
    return [];
  }

  const results = [];
  const batches = chunkArray(skus, BATCH_SIZE);

  for (const batch of batches) {
    await fetchPaginatedBatch(batch, results);
  }

  console.log(`✅ Fetched ${results.length} WPS items for ${skus.length} SKUs.`);
  return results;
};

/**
 * Fetches paginated data for a single batch of SKUs.
 * @param {string[]} batch - A batch of SKUs.
 * @param {Object[]} results - Collector array for results.
 */
const fetchPaginatedBatch = async (batch, results) => {
  let cursor = null;
  let retries = 0;

  while (true) {
    try {
      const response = await axios.get(BASE_URL, {
        headers: {
          Authorization: `Bearer ${WPS_API_TOKEN}`,
        },
        params: {
          'filter[sku]': batch.join(','),
          'include': 'inventory,brand,products,products.items,products.features,images',
          'page[size]': PAGE_SIZE,
          ...(cursor ? { 'page[cursor]': cursor } : {}),
        },
      });

      const items = response.data?.data || [];
      const meta = response.data?.meta?.cursor || {};

      results.push(...items.filter(Boolean));

      if (!meta.next) break;
      cursor = meta.next;

    } catch (error) {
      if (++retries > MAX_RETRIES) {
        console.error(`❌ Failed batch [${batch.join(', ')}] after ${MAX_RETRIES} retries.`);
        break;
      }
      console.warn(`🔄 Retry ${retries}/${MAX_RETRIES} for batch [${batch.join(', ')}]`);
      await delay(1000 * retries);
    }
  }
};

/**
 * Utility to chunk an array into fixed-size batches.
 * @param {Array} arr - Input array.
 * @param {number} size - Chunk size.
 * @returns {Array[]} - Array of chunks.
 */
const chunkArray = (arr, size) => {
  const result = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
};

module.exports = { fetchWPSDetailsBySkus };
