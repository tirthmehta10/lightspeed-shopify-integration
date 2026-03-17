// ./src/services/wps/checkWpsAvailability.js
const axios = require('axios');

const WAREHOUSE_FIELD_TO_CODE = {
  id_warehouse: 'ID',  // Idaho
  ga_warehouse: 'GA',
  tx_warehouse: 'TX',
  in_warehouse: 'IN',
  pa_warehouse: 'PA',
  pa2_warehouse: 'PA2',
  ca_warehouse: 'CA',
};

// Adjust the priority if your shipping preferences change
const WAREHOUSE_PRIORITY = ['ID', 'GA', 'TX', 'IN', 'PA', 'PA2', 'CA'];

class WpsChecker {
  constructor(token) {
    this.token = token;
  }

  /**
   * Returns per-warehouse availability + helpers.
   * Example:
   * {
   *   exists: true,
   *   total: 7,
   *   warehouses: { ID:0, GA:7, TX:0, IN:0, PA:0, PA2:0, CA:0 },
   *   idQuantity: 0,
   *   bestWarehouse: 'GA'
   * }
   */
  async checkSkuAvailability(sku) {
    try {
      const url = `https://api.wps-inc.com/items?filter[sku]=${encodeURIComponent(sku)}&include=inventory`;
      const res = await axios.get(url, {
        headers: { Authorization: `Bearer ${this.token}` }
      });

      const item = res.data?.data?.[0];
      const inv = item?.inventory?.data;

      if (!inv) {
        return {
          exists: false,
          total: 0,
          warehouses: {},
          idQuantity: 0,
          bestWarehouse: null
        };
      }

      const warehouses = {};
      for (const [field, code] of Object.entries(WAREHOUSE_FIELD_TO_CODE)) {
        warehouses[code] = Number(inv[field] ?? 0);
      }

      const idQuantity = warehouses.ID || 0;
      const total = Number(inv.total ?? 0);

      // Prefer first non-zero by priority
      const bestWarehouse = WAREHOUSE_PRIORITY.find((code) => (warehouses[code] || 0) > 0) || null;

      return {
        exists: total > 0,
        total,
        warehouses,
        idQuantity,
        bestWarehouse
      };
    } catch (error) {
      console.error(`❌ Error checking SKU ${sku}:`, error.message);
      return {
        exists: false,
        total: 0,
        warehouses: {},
        idQuantity: 0,
        bestWarehouse: null
      };
    }
  }

  /**
   * Choose a warehouse that can satisfy the required qty for this item.
   * Returns the first warehouse (by WAREHOUSE_PRIORITY) with >= requiredQty.
   */
  pickWarehouseForQty(availability, requiredQty = 1) {
    for (const code of WAREHOUSE_PRIORITY) {
      if ((availability.warehouses?.[code] || 0) >= requiredQty) return code;
    }
    return null;
  }

  static getPriority() {
    return WAREHOUSE_PRIORITY.slice();
  }
}

module.exports = WpsChecker;
