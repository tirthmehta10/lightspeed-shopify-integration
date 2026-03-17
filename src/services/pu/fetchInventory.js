// src/services/pu/fetchInventory.js
const { createPuClient } = require("./client");

const CHUNK_SIZE = 50;

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function fetchPuInventory(partNumbers = []) {
  if (!partNumbers.length) return [];

  const client = createPuClient();
  const batches = chunk(partNumbers, CHUNK_SIZE);
  const results = [];

  for (const batch of batches) {
    // ✅ encode path param (important for '-' etc.)
    const encoded = encodeURIComponent(batch.join(","));
    const url = `/v1/parts/inventory/${encoded}`;

    try {
      const res = await client.get(url);

      // ✅ DEBUG LOGS (temporary)
      //console.log("✅ PU INVENTORY URL:", url);
      //console.log("✅ PU INVENTORY STATUS:", res.status);
      //console.log("✅ PU INVENTORY RAW:", JSON.stringify(res.data, null, 2));

      // Keep this simple for now; we may adjust after seeing RAW JSON
      const availability =
        res.data?.availability ||
        res.data?.data?.availability ||
        [];

      results.push(...availability);
    } catch (err) {
      console.error("❌ PU INVENTORY FAILED:", url);
      console.error("❌ STATUS:", err.response?.status);
      console.error("❌ BODY:", JSON.stringify(err.response?.data, null, 2));
      throw err; // stop run so you don’t get fake OOS
    }
  }

  return results;
}

module.exports = { fetchPuInventory };
