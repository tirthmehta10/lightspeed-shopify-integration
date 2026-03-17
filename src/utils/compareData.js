// src/compareData.js

const compareData = (lightSpeedData, shopifyData) => {
  const changes = [];

  // Compare each LightSpeed product with Shopify
  lightSpeedData.forEach(lsProduct => {
    const shopifyProduct = shopifyData.find(shProduct => shProduct.sku === lsProduct.PartNumber);

    if (shopifyProduct) {
      // Compare prices (convert to numbers for safety)
      const lsPrice = parseFloat(lsProduct.CurrentActivePrice);
      const shPrice = parseFloat(shopifyProduct.price);
      if (lsPrice !== shPrice) {
        changes.push({
          sku: lsProduct.PartNumber,
          field: 'price',
          oldValue: shPrice,
          newValue: lsPrice,
          variantId: shopifyProduct.variantId // Needed for Shopify update
        });
      }

      // Compare inventory
      if (lsProduct.Avail !== shopifyProduct.inventory) {
        changes.push({
          sku: lsProduct.PartNumber,
          field: 'inventory',
          oldValue: shopifyProduct.inventory,
          newValue: lsProduct.Avail,
          variantId: shopifyProduct.variantId
        });
      }
    } else {
      // Product exists in LightSpeed but not Shopify (optional: handle new products)
      changes.push({
        sku: lsProduct.PartNumber,
        field: 'new_product',
        message: 'Product exists in LightSpeed but not Shopify'
      });
    }
  });

  return changes;
};

module.exports = { compareData };