
// Load environment variables from .env file
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });


// Import the fetchLightSpeedData function
const { fetchLightSpeedData } = require('../src/services/lightspeed/fetchProducts');

// Define an async function to test the fetchLightSpeedData function
const testFetchLightSpeedData = async () => {
  console.log('Starting test...');

  try {
    // Call the fetchLightSpeedData function
    console.log('Fetching data from LightSpeed...');
    const data = await fetchLightSpeedData();

    // Log the fetched data
    console.log('Fetched Data:', JSON.stringify(data, null, 2)); // Pretty-print JSON
  } catch (error) {
    // Log any errors
    console.error('Test failed:', error);
  } finally {
    console.log('Test completed.');
  }
};

// Run the test function
testFetchLightSpeedData();