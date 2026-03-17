const path = require('path');
const sharp = require('sharp');
const axios = require('axios');
const fs = require('fs-extra');
const os = require('os');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const { generateLightSpeedInventoryReport } = require('../../../debug/fetchWpsDraftReport');
const { fetchWPSDetailsBySkus } = require('../../services/wps/fetchSkuDetails');
const { syncWpsToShopify } = require('../../services/shopify/enrichFromWps');
const { generateDescription } = require('../../services/ai/generateDescription');

// ================== CONFIG ==================
const OUTPUT_DIR = path.join(__dirname, '../../../output');
const ACTIVATED_JSON = path.join(OUTPUT_DIR, 'wps-activated-latest.json');
fs.ensureDirSync(OUTPUT_DIR);

const LOG_DIR = path.join(__dirname, '../../../logs/wps');
const LOG_FILE = path.join(LOG_DIR, 'wps-activated.log');
fs.ensureDirSync(LOG_DIR);
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'w', encoding: 'utf8' });
const baseLog = console.log.bind(console);
const baseError = console.error.bind(console);

function writeLog(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  logStream.write(line + os.EOL);
}

console.log = (...args) => {
  baseLog(...args);
  writeLog(...args);
};

console.error = (...args) => {
  baseError(...args);
  writeLog(...args);
};

// set to true to print emojis; false = ASCII-only logs (Windows-safe)
const USE_EMOJI = false;
const I = s => (USE_EMOJI ? s : '');  // icon helper

// ================== IMAGES ==================
const IMAGE_CONFIG = {
  outputDir: path.join(__dirname, '../../../shopify-images'),
  padding: 250,
  background: { r: 255, g: 255, b: 255, alpha: 1 },
  quality: 90
};
fs.ensureDirSync(IMAGE_CONFIG.outputDir);

// ================== RUN STATE ==================
const activatedLog = [];
const RUN_TS = new Date().toISOString();

async function processImage(imageUrl, sku, imageIndex) {
  try {
    const response = await axios.get(imageUrl, { responseType: 'arraybuffer' });
    const rawBuffer = Buffer.from(response.data, 'binary');
    const SHOPIFY_MAX_PX = 4500;
    let meta = await sharp(rawBuffer).metadata();
    let width = meta.width;
    let height = meta.height;

    // Resize down if image would exceed Shopify's 25MP limit
    let buffer = rawBuffer;
    if (width > SHOPIFY_MAX_PX || height > SHOPIFY_MAX_PX) {
      console.log(`   ⚠️ Image too large (${width}x${height}) for SKU ${sku}, resizing to fit within ${SHOPIFY_MAX_PX}px...`);
      buffer = await sharp(rawBuffer)
        .resize(SHOPIFY_MAX_PX, SHOPIFY_MAX_PX, { fit: 'inside', withoutEnlargement: true })
        .toBuffer();
      const resizedMeta = await sharp(buffer).metadata();
      width = resizedMeta.width;
      height = resizedMeta.height;
      console.log(`   ✅ Resized to ${width}x${height}`);
    }

    const filename = `${sku}${imageIndex > 0 ? `-${imageIndex}` : ''}.jpg`;
    const outputPath = path.join(IMAGE_CONFIG.outputDir, filename);

    if (width === height) {
      await sharp(buffer)
        .flatten({ background: IMAGE_CONFIG.background })
        .jpeg({ quality: IMAGE_CONFIG.quality })
        .toFile(outputPath);
      return {
        path: outputPath,
        processed: false,
        originalDimensions: `${width}x${height}`,
        finalDimensions: `${width}x${height}`
      };
    }

    const maxDimension = Math.max(width, height);
    const targetSize = maxDimension + IMAGE_CONFIG.padding * 2;

    await sharp(buffer)
      .flatten({ background: IMAGE_CONFIG.background })
      .extend({
        top: Math.ceil((targetSize - height) / 2),
        bottom: Math.floor((targetSize - height) / 2),
        left: Math.ceil((targetSize - width) / 2),
        right: Math.floor((targetSize - width) / 2),
        background: IMAGE_CONFIG.background
      })
      .jpeg({ quality: IMAGE_CONFIG.quality })
      .toFile(outputPath);

    return {
      path: outputPath,
      processed: true,
      originalDimensions: `${width}x${height}`,
      finalDimensions: `${targetSize}x${targetSize}`
    };
  } catch (error) {
    console.error(`Error processing image for ${sku}:`, error.message);
    return null;
  }
}

(async () => {
  try {
    const draftReport = await generateLightSpeedInventoryReport();
    const skus = draftReport.map(item => item.lightSpeed.sku).filter(Boolean);
    console.log(`${I('🔍 ')}Found ${skus.length} SKUs in DRAFT to check in WPS.`);

    if (!skus.length) {
      console.log('No SKUs found in DRAFT mode. Exiting...');
      return;
    }

    console.log(`${I('🔄 ')}Fetching WPS details for SKUs...`);
    const wpsDetails = await fetchWPSDetailsBySkus(skus);

    if (!wpsDetails.length) {
      console.log('No matching WPS details found.');
      return;
    }

    console.log(`Detailed WPS Data for ${wpsDetails.length} matching SKUs:\n`);

    for (const [index, item] of wpsDetails.entries()) {
      console.log(`[ #${index + 1} ] SKU: ${item.sku}`);
      console.log(`  - ID: ${item.id}`);
      console.log(`  - Product ID: ${item.product_id}`);
      console.log(`  - Name: ${item.name}`);

      const brand = item.brand?.data;
      if (brand) {
        console.log(`  - Brand:`);
        console.log(`      ID: ${brand.id}`);
        console.log(`      Name: ${brand.name}`);
      }

      console.log(`  - List Price: $${item.list_price}`);
      console.log(`  - Dealer Price: $${item.standard_dealer_price}`);
      console.log(`  - MAP Price: $${item.mapp_price}`);
      console.log(`  - Drop Ship Fee: $${item.drop_ship_fee}`);
      console.log(`  - Weight: ${item.weight} lbs`);
      console.log(`  - UPC: ${item.upc}`);
      console.log(`  - Status: ${item.status}`);
      console.log(`  - Product Type: ${item.product_type}`);
      console.log(`  - Drop Ship Eligible: ${item.drop_ship_eligible}`);

      const inventory = item.inventory?.data;
      if (inventory) {
        console.log(`  - Inventory Totals:`);
        console.log(`      Total: ${inventory.total}`);
        console.log(`      Idaho: ${inventory.id_warehouse}`);
      }

      const productData = item.products?.data?.[0];
      if (productData) {
        console.log(`  - Base Product Name: ${productData.name}`);
        if (productData.features?.data?.length) {
          console.log(`  - Features (${productData.features.data.length}):`);
          productData.features.data.forEach((feature, fIndex) => {
            console.log(`      ${fIndex + 1}. ${feature.name}`);
          });
        }
      }

      // Images
      const images = item.images?.data || [];
      const processedImages = [];
      if (images.length > 0) {
        console.log(`\n  Processing ${images.length} image(s)...`);
        for (let i = 0; i < images.length; i++) {
          const img = images[i];
          try {
            const result = await processImage(
              `https://${img.domain}${img.path}${img.filename}`,
              item.sku,
              i
            );
            if (result) {
              processedImages.push(result.path);
              const msg = result.processed
                ? `  Processed image ${i + 1}: ${path.basename(result.path)}  (${result.originalDimensions} -> ${result.finalDimensions})`
                : `  Skipped (already square): ${path.basename(result.path)}  (${result.originalDimensions})`;
              console.log(msg);
            }
          } catch (error) {
            console.error(`  Failed to process image ${i + 1}: ${error.message}`);
          }
        }

        // Generate SEO description via Claude before syncing
        const productData = item.products?.data?.[0];
        const features = productData?.features?.data || [];
        item.bodyHtml = await generateDescription({
          name: item.name,
          brand: item.brand?.data?.name || '',
          sku: item.sku,
          productType: item.product_type || '',
          price: item.list_price,
          description: productData?.description || '',
          features: features.map(f => f.name).join('\n'),
          fitsOn: ''
        }) ?? null;
        if (item.bodyHtml) {
          console.log(`  Claude description generated for ${item.sku}`);
          console.log(`  ---- GENERATED DESCRIPTION START ----`);
          console.log(item.bodyHtml);
          console.log(`  ---- GENERATED DESCRIPTION END ----`);
        } else {
          console.log(`  Claude fallback — using raw features for ${item.sku}`);
        }

        // Sync to Shopify
        console.log('\n  Syncing to Shopify...');
        /**
         * Your syncWpsToShopify should return something like this (fields are flexible):
         * {
         *   created: boolean,
         *   productId: string,
         *   variantId: string,
         *   handle: string,
         *   status: 'ACTIVE'|'DRAFT',
         *   published: boolean,
         *   publishedAt: string | null,
         *   title: string
         * }
         */
        const syncRes = await syncWpsToShopify(item, processedImages);

        // Treat as "activated" if it was created and is visible/active
        const isActivated =
          !!(syncRes?.published ||
             (typeof syncRes?.status === 'string' && syncRes.status.toUpperCase() === 'ACTIVE') ||
             syncRes?.publishedAt);

        if (syncRes?.created && isActivated) {
          activatedLog.push({
            runAt: RUN_TS,
            sku: item.sku,
            name: syncRes?.title || item.name,
            shopifyProductId: syncRes?.productId || '',
            shopifyVariantId: syncRes?.variantId || '',
            handle: syncRes?.handle || '',
            published: true
          });
        }
      }

      console.log('\n' + '-'.repeat(60) + '\n');
    }

    // ================== WRITE SINGLE JSON (overwrite) ==================
    const summary = {
      generatedAt: RUN_TS,
      totalActivated: activatedLog.length,
      items: activatedLog
    };
    await fs.writeJson(ACTIVATED_JSON, summary, { spaces: 2 });

    console.log('All SKU data processed and synced successfully.');
    console.log('Images saved to:', IMAGE_CONFIG.outputDir);
    console.log('Activated products JSON (overwritten each run):', ACTIVATED_JSON);
  } catch (err) {
    console.error('Processing failed:', err.message);
  } finally {
    logStream.end();
  }
})();
