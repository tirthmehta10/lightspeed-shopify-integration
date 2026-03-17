// src/jobs/catalog/syncPuXmlToShopify.js
'use strict';

const path = require('path');
const axios = require('axios');
const sharp = require('sharp');
const AdmZip = require('adm-zip');
const fs = require('fs-extra');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
const { loadXmlParts, indexBySkuFields } = require('../../parsers/puXmlParser');
const { syncPuToShopify } = require('../../services/shopify/enrichFromPu');
const { generateDescription } = require('../../services/ai/generateDescription');

// ---------- dirs ----------
const IMAGES_DIR = path.resolve(__dirname, '../../../shopify-images');
const OUTPUT_DIR = path.resolve(__dirname, '../../../output');
fs.ensureDirSync(IMAGES_DIR);
fs.ensureDirSync(OUTPUT_DIR);

// ---------- image pipeline (square with padding) ----------
const IMAGE_CONFIG = {
  outputDir: IMAGES_DIR,
  padding: 250,
  background: { r: 255, g: 255, b: 255, alpha: 1 },
  quality: 90
};

// --------- helpers ----------
function isZipContentType(ctype = '') {
  const t = String(ctype).toLowerCase();
  return t.includes('application/zip') || t.includes('application/x-zip') || t === 'application/octet-stream';
}

function isImageContentType(ctype = '') {
  return String(ctype).toLowerCase().startsWith('image/');
}

function decodeLemansBundleUrls(maybeLemansZipUrl) {
  // Many PU images look like:
  // http://asset.lemansnet.com/z/<BASE64>
  // The base64 decodes into: "/4/F/1/<GUID>,/5/D/0/<GUID>,..."
  // Those often work as direct image URLs:
  // http://asset.lemansnet.com/4/F/1/<GUID>
  // This avoids downloading the ZIP and can be much faster at scale.
  try {
    const u = new URL(maybeLemansZipUrl);
    if (!/asset\.lemansnet\.com$/i.test(u.hostname)) return null;

    // path usually begins with /z/<base64>
    const parts = u.pathname.split('/').filter(Boolean);
    const zIndex = parts.findIndex(p => p.toLowerCase() === 'z');
    if (zIndex === -1) return null;

    const b64 = parts[zIndex + 1];
    if (!b64) return null;

    const decoded = Buffer.from(b64, 'base64').toString('utf8'); // "/4/F/1/..,/5/D/0/.."
    const rawPaths = decoded
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(p => (p.startsWith('/') ? p.slice(1) : p)); // remove leading slash

    if (!rawPaths.length) return null;

    // Return absolute URLs for each image path
    return rawPaths.map(p => `http://asset.lemansnet.com/${p}`);
  } catch {
    return null;
  }
}

async function squarePadAndSave(buffer, outputPath) {
  const meta = await sharp(buffer).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) return null;

  // already square
  if (w === h) {
    await sharp(buffer)
      .flatten({ background: IMAGE_CONFIG.background })
      .jpeg({ quality: IMAGE_CONFIG.quality })
      .toFile(outputPath);
    return outputPath;
  }

  const maxDim = Math.max(w, h);
  const target = maxDim + IMAGE_CONFIG.padding * 2;

  await sharp(buffer)
    .flatten({ background: IMAGE_CONFIG.background })
    .extend({
      top: Math.ceil((target - h) / 2),
      bottom: Math.floor((target - h) / 2),
      left: Math.ceil((target - w) / 2),
      right: Math.floor((target - w) / 2),
      background: IMAGE_CONFIG.background
    })
    .jpeg({ quality: IMAGE_CONFIG.quality })
    .toFile(outputPath);

  return outputPath;
}

// ZIP-aware (and Lemans-bundle-aware) downloader/processor
// ✅ Returns an ARRAY of saved image paths (even if only 1)
async function processImage(imageUrl, key) {
  const savedPaths = [];

  // --- FAST PATH (no ZIP download): decode Lemans bundle and fetch each image directly ---
  // If these URLs work, you avoid downloading the ZIP file entirely.
  const directUrls = decodeLemansBundleUrls(imageUrl);
  if (directUrls && directUrls.length) {
    // Try direct image fetch for each
    for (let i = 0; i < directUrls.length; i++) {
      const url = directUrls[i];
      const filename = `${key}-${String(i + 1).padStart(2, '0')}.jpg`;
      const outputPath = path.join(IMAGE_CONFIG.outputDir, filename);

      try {
        const resp = await axios.get(url, {
          responseType: 'arraybuffer',
          timeout: 30000,
          maxRedirects: 5,
          headers: { Accept: 'image/*,*/*' }
        });

        const ctype = (resp.headers['content-type'] || '').toLowerCase();
        if (!isImageContentType(ctype)) {
          // If direct URLs don’t return images in your case, break and fallback to ZIP route
          savedPaths.length = 0;
          break;
        }

        const buf = Buffer.from(resp.data);
        const out = await squarePadAndSave(buf, outputPath);
        if (out) savedPaths.push(out);
      } catch {
        // If direct fetch fails for any reason, fallback to ZIP route
        savedPaths.length = 0;
        break;
      }
    }

    if (savedPaths.length) {
      return savedPaths; // ✅ fast route success
    }
    // else continue to ZIP fallback below
  }

  // --- ZIP FALLBACK: download the bundle (ZIP) and extract ALL images ---
  try {
    const resp = await axios.get(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 30000,
      maxRedirects: 5,
      headers: { Accept: 'image/*,application/zip,application/x-zip-compressed,*/*' }
    });

    const ctype = (resp.headers['content-type'] || '').toLowerCase();
    const buffer = Buffer.from(resp.data);

    // If ZIP, extract ALL images (sorted)
    if (isZipContentType(ctype)) {
      let zip;
      try {
        zip = new AdmZip(buffer);
      } catch (zErr) {
        console.warn(`⚠️ Failed to read zip for ${key}: ${zErr.message}`);
        return [];
      }

      const entries = zip
        .getEntries()
        .filter(e => !e.isDirectory && /\.(jpe?g|png|webp)$/i.test(e.entryName));

      // ✅ sort images in a stable/clean order
      entries.sort((a, b) => a.entryName.localeCompare(b.entryName));

      if (!entries.length) {
        console.warn(`⚠️ Zip has no images for ${key} (content-type=${ctype})`);
        return [];
      }

      for (let i = 0; i < entries.length; i++) {
        const imgBuffer = entries[i].getData();
        const filename = `${key}-${String(i + 1).padStart(2, '0')}.jpg`;
        const outputPath = path.join(IMAGE_CONFIG.outputDir, filename);

        const out = await squarePadAndSave(imgBuffer, outputPath);
        if (out) savedPaths.push(out);
      }

      return savedPaths;
    }

    // If not ZIP, but direct image, process as single
    if (isImageContentType(ctype)) {
      const filename = `${key}-01.jpg`;
      const outputPath = path.join(IMAGE_CONFIG.outputDir, filename);
      const out = await squarePadAndSave(buffer, outputPath);
      if (out) savedPaths.push(out);
      return savedPaths;
    }

    console.warn(`⚠️ Skip image for ${key}: not an image/zip (content-type=${ctype})`);
    return [];
  } catch (e) {
    console.error(`❌ Image process failed for ${key}: ${e.message}`);
    return [];
  }
}

// ---------- bullets → HTML ----------
function bulletsToHtml(bulletsArr) {
  const safe = s => (s || '').toString().trim();
  const bullets = (bulletsArr || []).map(safe).filter(Boolean);
  if (!bullets.length) return '';
  return `<ul>\n${bullets.map(b => `  <li>${b}</li>`).join('\n')}\n</ul>`;
}

// ---------- title cleanup ----------
function cleanForTitle(s = '') {
  return String(s)
    .replace(/[–—]/g, '-')
    .replace(/[\-_,.\/\\|+~#@!$%^&*`"’'“”?<>{}\[\]()]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ---------- output helpers ----------
function stamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function sanitizeForFile(name = '') {
  return name.replace(/[^a-z0-9]+/gi, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toUpperCase();
}

// pick exact part node for SKU
function pickExactPartForSku(xmlMatches, sku) {
  const s = (sku || '').trim();
  return (
    xmlMatches.find(p => (p.punctuatedPartNumber || '').trim() === s) ||
    xmlMatches.find(p => (p.partNumber || '').trim() === s) ||
    xmlMatches.find(p => (p.supplierNumber || '').trim() === s) ||
    xmlMatches[0] ||
    null
  );
}

(async () => {
  try {
    console.time('TOTAL');

    // 1) Load XML
    const XML_PATH = path.resolve(__dirname, '../../../data/pu_parts.xml');
    console.log('🔎 XML path:', XML_PATH);

    const xmlParts = loadXmlParts(XML_PATH);
    const xmlIdx = indexBySkuFields(xmlParts, ['punctuatedPartNumber', 'partNumber', 'supplierNumber']);
    console.log(`📦 XML parts loaded: ${xmlParts.length}`);

    // 2) Fetch Lightspeed (PU only)
    const ls = await fetchLightSpeedData();
    const lsPu = ls.filter(p => p.SupplierCode === 'PU' && p.PartNumber);
    console.log(`🧩 Lightspeed PU rows: ${lsPu.length}`);

    const brandBuckets = new Map();

    let idx = 0;
    for (const row of lsPu) {
      idx++;
      const sku = (row.PartNumber || '').trim();
      if (!sku) continue;

      console.log(`\n[${idx}/${lsPu.length}] 🔎 SKU ${sku} → XML...`);

      const xmlMatches = xmlIdx.get(sku) || [];
      if (!xmlMatches.length) { console.log('   ↪︎ no XML match, skip'); continue; }

      const part = pickExactPartForSku(xmlMatches, sku);
      if (!part) { console.log('   ↪︎ no usable part, skip'); continue; }

      const brand = part.brandName || '';
      const productNameFallback = part.productName || row.Description || 'Product';

      // Title: "<Brand> <Sanitized PartDescription> - <SKU>"
      const baseTitleRaw = part.partDescription || productNameFallback;
      const sanitizedPartDesc = cleanForTitle(baseTitleRaw);

      const startsWithBrand =
        sanitizedPartDesc.toLowerCase().startsWith((brand || '').toLowerCase() + ' ');

      const left = startsWithBrand ? sanitizedPartDesc : `${brand} ${sanitizedPartDesc}`.trim();
      const title = `${left} - ${sku}`;

      // bullets from THIS part only
      const mergedBullets = Array.from(new Set((part.bullets || []).filter(Boolean)));
      const claudeHtml = await generateDescription({
        name: part.partDescription || productNameFallback,
        brand: brand || '',
        sku,
        productType: part.productName || '',
        price: part.baseRetailPrice || 0,
        features: mergedBullets.join('\n')
      });
      if (claudeHtml) {
        console.log(`\n---- GENERATED DESCRIPTION START [${sku}] ----\n${claudeHtml}\n---- GENERATED DESCRIPTION END ----\n`);
      }
      const bodyHtml = claudeHtml ?? bulletsToHtml(mergedBullets);

      // price for THIS sku only
      const price = Number(part.baseRetailPrice || 0) || 0;

      // ✅ images: still read part.partImage, but now it yields MULTIPLE images
      const imageUrls = [];
      if (part.partImage) imageUrls.push(part.partImage);

      const processedImages = [];
      for (let i = 0; i < imageUrls.length; i++) {
        const url = imageUrls[i];

        // Keep your key naming stable
        const fileKey = i === 0 ? `${sku}-main` : `${sku}-${i}`;

        // ✅ now returns an array of files
        const paths = await processImage(url, fileKey);
        if (Array.isArray(paths) && paths.length) processedImages.push(...paths);
      }
      console.log(`   📸 XML imageBundles=${imageUrls.length}, processedImages=${processedImages.length}`);

      // We always request publish=true; Shopify-side will apply ONLY if product is DRAFT.
      const item = {
        sku,
        _puPayload: {
          mode: 'SINGLE_SKU',
          publish: true,
          title,
          vendor: brand,
          tags: brand ? [brand] : [],
          bodyHtml,
          variant: { sku, price }
        }
      };

      console.time(`   ⏫ Shopify sync ${sku}`);
      const result = await syncPuToShopify(item, processedImages);
      console.timeEnd(`   ⏫ Shopify sync ${sku}`);

      const key = brand || 'UNKNOWN-BRAND';
      if (!brandBuckets.has(key)) brandBuckets.set(key, []);
      brandBuckets.get(key).push({
        sku,
        brand: key,
        title,
        publishRequested: true,
        applied: result?.applied || false,
        reason: result?.reason || null,
        productId: result?.productId || null,
        imagesSaved: processedImages
      });
    }

    // write per-brand output
    if (brandBuckets.size) {
      const ts = stamp();
      for (const [brand, arr] of brandBuckets.entries()) {
        const fname = `${sanitizeForFile(brand)}-${ts}.json`;
        const fpath = path.join(OUTPUT_DIR, fname);
        await fs.writeJson(fpath, arr, { spaces: 2 });
        console.log(`📝 Wrote ${arr.length} items → ${fpath}`);
      }
    } else {
      console.log('ℹ️ Nothing processed.');
    }

    console.timeEnd('TOTAL');
    console.log('🖼️ Images saved to:', IMAGES_DIR);
    console.log('📂 JSON summaries saved to:', OUTPUT_DIR);
  } catch (err) {
    console.error('❌ Failed:', err.message);
  }
})();