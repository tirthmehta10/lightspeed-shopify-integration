require('dotenv').config({ path: '../.env' }); // Load environment variables
const axios = require('axios');

const fetchLightSpeedData = async () => {
  const allProducts = [];
  const top = 1000; // Number of records per request
  let skip = 0;
  let moreRecords = true;

  try {
    while (moreRecords) {
      const url = `${process.env.LIGHTSPEED_API_URL}/Part/76246112?$top=${top}&$skip=${skip}&$orderby=PartNumber`;
      const response = await axios.get(url, {
        auth: {
          username: process.env.LIGHTSPEED_USERNAME,
          password: process.env.LIGHTSPEED_PASSWORD,
        },
        headers: {
          Accept: 'application/json',
        },
      });

      const data = response.data;

      if (data.length === 0) {
        moreRecords = false; // No more records to fetch
      }

      allProducts.push(...data);
      skip += top; // Increment skip by the number of records fetched
    }
    //console.log(`Total Products in LightSpeed: ${allProducts.length}`);
  } catch (error) {
    console.error('Error fetching data from LightSpeed:', {
      message: error.message,
      status: error.response?.status,
      data: error.response?.data,
      url: error.config?.url,
    });
  }

  return allProducts;
};

module.exports = { fetchLightSpeedData };
