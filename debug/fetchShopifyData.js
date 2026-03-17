const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { fetchShopifyData } = require('../src/services/shopify/fetchProducts');

(async () => {
  console.log('Fetching data from Shopify...');
  try {
    const data = await fetchShopifyData();
    console.log('Fetched Data:', JSON.stringify(data, null, 2));
  } catch (error) {
    console.error('Error during test:', error);
  }
})();
