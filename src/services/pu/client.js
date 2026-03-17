// src/services/pu/puClient.js
const axios = require("axios");

function createPuClient(extraHeaders = {}) {
  const baseURL = process.env.PU_BASE_URL;
  const apiKey = process.env.PU_API_KEY;

  if (!baseURL) throw new Error("PU_BASE_URL missing in .env");
  if (!apiKey) throw new Error("PU_API_KEY missing in .env");

  // Optional (only if PU gives you a token later)
  const bearerToken = process.env.PU_BEARER_TOKEN; // optional

  const client = axios.create({
    baseURL: String(baseURL).replace(/\/+$/, ""), // ✅ remove trailing slash
    timeout: 30000,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",

      // ✅ Lemans API key auth (send both common header names)
      "x-api-key": apiKey,
      "api-key": apiKey,

      ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      ...extraHeaders,
    },
  });

  return client;
}

module.exports = { createPuClient };
