// src/services/pu/checkAvailability.js
const { fetchPuInventory } = require("./fetchInventory");

// Warehouse priority (based on your RAW response)
const WAREHOUSE_PRIORITY = ["WI", "NY", "TX", "NV", "NC"];

function toQty(v) {
  // PU returns quantities as strings: "20", "0", or "null"
  if (v === null || v === undefined) return 0;
  const s = String(v).trim().toLowerCase();
  if (s === "null" || s === "na" || s === "") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

class PuChecker {
  /**
   * Returns a Map keyed by the ORIGINAL input sku (ex: "RRL-1", "0510-0295")
   * and value:
   * {
   *   partNumber: "RRL1" or "05100295" (PU normalized)
   *   total: number
   *   warehouses: { WI: 20, NY: 0, ... }
   *   bestWarehouse: "WI" (first non-zero by priority)
   * }
   */
  async checkMany(inputPartNumbers = []) {
    const raw = await fetchPuInventory(inputPartNumbers);

    // Build map by PU part number (PU returns partNumber without dashes)
    const mapByPuPart = new Map();

    for (const rec of raw || []) {
      const puPartNumber = String(rec.partNumber || "").trim();
      if (!puPartNumber) continue;

      const warehouses = {};
      let total = 0;

      // PU format: warehouses: [{warehouse:"WI", quantity:"20"}, ...]
      for (const w of rec.warehouses || []) {
        const code = String(w.warehouse || "").trim().toUpperCase();
        const qty = toQty(w.quantity);
        if (!code) continue;
        warehouses[code] = qty;
        total += qty;
      }

      const bestWarehouse =
        WAREHOUSE_PRIORITY.find((c) => (warehouses[c] || 0) > 0) || null;

      mapByPuPart.set(puPartNumber, {
        partNumber: puPartNumber,
        total,
        warehouses,
        bestWarehouse,
      });
    }

    // Map each INPUT sku to the matching PU record
    // Example: input "RRL-1" -> normalized "RRL1" -> mapByPuPart.get("RRL1")
    const mapByInput = new Map();

    for (const input of inputPartNumbers || []) {
      const inputStr = String(input || "").trim();
      if (!inputStr) continue;

      const normalized = inputStr.replace(/-/g, "");
      const hit = mapByPuPart.get(normalized) || mapByPuPart.get(inputStr);

      if (hit) {
        mapByInput.set(inputStr, hit);
      } else {
        // if not found, still return empty availability
        mapByInput.set(inputStr, {
          partNumber: normalized,
          total: 0,
          warehouses: {},
          bestWarehouse: null,
        });
      }
    }

    return mapByInput;
  }

  pickWarehouseForQty(availability, requiredQty = 1) {
    for (const wh of WAREHOUSE_PRIORITY) {
      if ((availability.warehouses?.[wh] || 0) >= requiredQty) return wh;
    }
    return null;
  }

  static getPriority() {
    return WAREHOUSE_PRIORITY.slice();
  }
}

module.exports = PuChecker;
