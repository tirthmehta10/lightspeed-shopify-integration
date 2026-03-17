// src/services/pu/createDropshipOrder.js
const { createPuClient } = require("./client");

// Allowed values based on PU Orders API
const ALLOWED_SHIP_METHOD = new Set(["ground"]);
const ALLOWED_CANCEL = new Set(["back_order", "cancel_quantity", "cancel_order"]);
const ALLOWED_DC = new Set(["WI", "NY", "TX", "NV", "NC"]);

// ---------------- helpers ----------------
function cut(str, max) {
  if (str === null || str === undefined) return "";
  return String(str).trim().substring(0, max);
}

function upper2(str) {
  return cut(str, 2).toUpperCase();
}

function isTruthy(v) {
  return String(v || "").toLowerCase() === "true";
}

function toInt(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x <= 0) {
    throw new Error(`Invalid quantity: ${n}`);
  }
  return Math.trunc(x);
}

// ---------------- payload builder ----------------
function buildDropshipPayload(input = {}) {
  const dealerNumber = process.env.PU_DEALER_NUMBER;
  if (!dealerNumber) throw new Error("Missing PU_DEALER_NUMBER in .env");

  const poNumber = cut(input.poNumber, 20);
  if (!poNumber) throw new Error("Missing poNumber");

  const shippingMethod = (
    input.shippingMethod ||
    process.env.PU_SHIPPING_METHOD ||
    "ground"
  ).toLowerCase();

  if (!ALLOWED_SHIP_METHOD.has(shippingMethod)) {
    throw new Error(`Invalid shipping_method: ${shippingMethod}`);
  }

  const cancellationPolicy = (
    input.cancellationPolicy ||
    process.env.PU_CANCELLATION_POLICY ||
    "back_order"
  ).toLowerCase();

  if (!ALLOWED_CANCEL.has(cancellationPolicy)) {
    throw new Error(`Invalid cancellation_policy: ${cancellationPolicy}`);
  }

  const validatePrice =
    typeof input.validatePrice === "boolean"
      ? input.validatePrice
      : isTruthy(process.env.PU_VALIDATE_PRICE);

  const requiresSignature =
    typeof input.requiresSignature === "boolean"
      ? input.requiresSignature
      : isTruthy(process.env.PU_REQUIRES_SIGNATURE);

  // ---------- ship_to_address ----------
  const ship = input.shipTo || {};
  const ship_to_address = {
    name: cut(ship.name, 30),
    address_line_1: cut(ship.address1, 30),
    address_line_2: cut(ship.address2, 30),
    city: cut(ship.city, 35),
    state: upper2(ship.state),
    postal_code: cut(ship.postalCode, 10),
    country: cut(ship.country || "US", 3) || "US",
  };

  if (
    !ship_to_address.name ||
    !ship_to_address.address_line_1 ||
    !ship_to_address.city ||
    !ship_to_address.state ||
    !ship_to_address.postal_code
  ) {
    throw new Error("Invalid ship_to_address (missing required fields)");
  }

  // ---------- line items ----------
  const items = Array.isArray(input.items) ? input.items : [];
  if (!items.length) throw new Error("No line items provided");

  const line_items = items.map((it, idx) => {
    const line_number = cut(it.lineNumber ?? String(idx + 1), 5);
    const part_number = cut(it.partNumber, 16);
    const quantity = toInt(it.quantity);

    if (!line_number) throw new Error(`Missing line_number at index ${idx}`);
    if (!part_number) throw new Error(`Missing part_number at index ${idx}`);

    const li = {
      line_number,
      part_number,
      quantity,
      currency: "USD",
    };

    // optional: ship_from_dc
    if (it.shipFromDc) {
      const dc = upper2(it.shipFromDc);
      if (!ALLOWED_DC.has(dc)) {
        throw new Error(`Invalid ship_from_dc: ${dc}`);
      }
      li.ship_from_dc = dc;
    }

    // optional: memo
    if (it.memo) li.memo = cut(it.memo, 30);

    // price required only if validate_price=true
    if (validatePrice) {
      const price = Number(it.price);
      if (!Number.isFinite(price)) {
        throw new Error(
          `validate_price=true but price missing for ${part_number}`
        );
      }
      li.price = price;
    }

    return li;
  });

  const payload = {
    dealer_number: String(dealerNumber),
    purchase_order_number: poNumber,
    shipping_method: shippingMethod,
    validate_price: validatePrice,
    cancellation_policy: cancellationPolicy,
    requires_signature: requiresSignature,
    ship_to_address,
    line_items,
  };

  // ✅ Credit card for CREDIT_CARD payment type dealers
  // Doc requires:
  // credit_card.last_four_digits (integer 0..9999)
  // credit_card.expiration_date (string mm/yy)
  const last4Raw = String(process.env.PU_CC_LAST4 || "").trim();
  const expRaw = String(process.env.PU_CC_EXPIRY || "").trim();

  // If dealer is CC-only, you should NOT silently skip this.
  if (last4Raw || expRaw) {
    const last4 = Number(last4Raw);

    if (!Number.isInteger(last4) || last4 < 0 || last4 > 9999) {
      throw new Error("PU_CC_LAST4 must be a 4-digit number (0000-9999).");
    }
    if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(expRaw)) {
      throw new Error("PU_CC_EXPIRY must be in format mm/yy (e.g., 12/27).");
    }

    payload.credit_card = {
      last_four_digits: last4,      // ✅ correct field name + integer
      expiration_date: expRaw,      // ✅ correct field name + mm/yy
    };
  }

  // optional marketplace fields
  if (input.marketplace?.name) {
    payload.marketplace_name = cut(input.marketplace.name, 20);
  }
  if (input.marketplace?.transactionId) {
    payload.marketplace_transaction_id = cut(input.marketplace.transactionId, 30);
  }

  return payload;
}

// ---------------- API call ----------------
async function createPuDropshipOrder(input) {
  // ✅ puClient already attaches api-key/x-api-key from .env
  const client = createPuClient();

  const payload = buildDropshipPayload(input);

  // ✅ Follow the Swagger spec:
  // POST /v2/orders/dropship
  const res = await client.post("/v2/orders/dropship", payload);

  return res.data;
}

module.exports = {
  createPuDropshipOrder,
  buildDropshipPayload,
};
