'use strict';

const path = require('path');
const fs = require('fs-extra');
const os = require('os');
const crypto = require('crypto');
const minimist = require('minimist');
const dayjs = require('dayjs');
const axios = require('axios');
const sharp = require('sharp');
const FormData = require('form-data');
const { parse } = require('csv-parse/sync');
const { GraphQLClient, gql } = require('graphql-request');

require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const { fetchLightSpeedData } = require('../../services/lightspeed/fetchProducts');
// Redis-backed Shopify cache
const { fetchShopifyDataCache } = require('../../services/shopify/fetchProductsCache');
const { generateDescription } = require('../../services/ai/generateDescription');

const ROOT = path.resolve(__dirname, '../../..');
const LOG_DIR = path.join(ROOT, 'logs');
const IMAGE_DIR = path.join(ROOT, 'shopify-images');
const RUN_ID = dayjs().format('YYYYMMDD-HHmmss');

fs.ensureDirSync(LOG_DIR);
fs.ensureDirSync(IMAGE_DIR);

let logStream = null;

const API_VERSION = '2025-01';
const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

if (!SHOPIFY_STORE || !SHOPIFY_TOKEN) {
  console.error('Missing SHOPIFY_STORE or SHOPIFY_ACCESS_TOKEN environment variables.');
  process.exit(1);
}

const SHOPIFY_GRAPHQL = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`;
const graphClient = new GraphQLClient(SHOPIFY_GRAPHQL, {
  headers: { 'X-Shopify-Access-Token': SHOPIFY_TOKEN }
});

// ===== SIZE MAP =====
const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', 'One Size'];
const SIZE_ALIASES = {
  'XXS': 'XS', 'X-SMALL': 'XS', 'EXTRA SMALL': 'XS',
  'SMALL': 'S', 'SML': 'S',
  'MEDIUM': 'M', 'MED': 'M',
  'LARGE': 'L',
  'X-LARGE': 'XL', 'EXTRA LARGE': 'XL',
  'XXL': 'XXL', '2XL': 'XXL', '2X': 'XXL',
  'XXXL': '3XL', '3XL': '3XL', '3X': '3XL',
  'XXXXL': '4XL', '4XL': '4XL', '4X': '4XL',
  'OS': 'One Size', 'O/S': 'One Size', 'ONE SIZE': 'One Size', 'ONE-SIZE': 'One Size', 'ONESIZE': 'One Size',
  'N/A': 'One Size'
};

// ===== LOGGING =====
function writeLog(level, message, extra = '') {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level.toUpperCase()}] ${message}${extra ? ` ${extra}` : ''}`;
  const target = level === 'warn' ? console.warn : level === 'error' ? console.error : console.log;
  target(line);
  if (logStream) logStream.write(line + os.EOL);
}

// ===== UTILS =====
function normalizeEncoding(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  const unicodeReplacements = [
    [/\u2019/g, "'"], [/\u2018/g, "'"], [/\u201C|\u201D/g, '"'],
    [/\u2013|\u2014/g, '-'], [/\u2026/g, '...'],
    [/\u00B0/g, '\u00B0'], [/\u00AE/g, '\u00AE'], [/\u2122/g, '\u2122'],
    [/\u00D7/g, '\u00D7'], [/\u00B7/g, '\u00B7']
  ];
  for (const [pattern, r] of unicodeReplacements) text = text.replace(pattern, r);
  const legacy = [
    [Buffer.from([0xE2,0x80,0x99]).toString(), "'"],
    [Buffer.from([0xE2,0x80,0x98]).toString(), "'"],
    [Buffer.from([0xE2,0x80,0x9C]).toString(), '"'],
    [Buffer.from([0xE2,0x80,0x9D]).toString(), '"'],
    [Buffer.from([0xE2,0x80,0x93]).toString(), '-'],
    [Buffer.from([0xE2,0x80,0x94]).toString(), '-'],
    [Buffer.from([0xE2,0x80,0xA6]).toString(), '...'],
    [Buffer.from([0xC2,0xB0]).toString(), '\u00B0'],
    [Buffer.from([0xC2,0xAE]).toString(), '\u00AE'],
    [Buffer.from([0xC2,0x99]).toString(), '\u2122'],
    [Buffer.from([0xC3,0x97]).toString(), '\u00D7'],
    [Buffer.from([0xC2,0xB7]).toString(), '\u00B7'],
    [Buffer.from([0xC2,0xBD]).toString(), '1/2'],
    [Buffer.from([0xC2,0xBC]).toString(), '1/4'],
    [Buffer.from([0xC2,0xBE]).toString(), '3/4']
  ];
  for (const [pattern, r] of legacy) text = text.split(pattern).join(r);
  return text.replace(/\uFFFD/g, '').trim();
}

function normalizeSize(rawSize) {
  if (!rawSize) return null;
  const normalized = normalizeEncoding(rawSize).toUpperCase().replace(/[^A-Z0-9\/\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (SIZE_ALIASES[normalized]) return SIZE_ALIASES[normalized];
  if (SIZE_ORDER.includes(normalized)) return normalized;
  if (/^(\d{2,3})(?:[\/xX](\d{2,3}))?$/.test(normalized)) return normalized;
  return normalized;
}
function sizeRank(size) {
  if (!size) return Number.MAX_SAFE_INTEGER;
  const idx = SIZE_ORDER.indexOf(size);
  if (idx >= 0) return idx;
  if (/^(\d{2,3})(?:[\/xX](\d{2,3}))?$/.test(size)) {
    const num = parseInt(size.split(/[\/xX]/)[0], 10);
    return SIZE_ORDER.length + num / 100;
  }
  return SIZE_ORDER.length + 1000;
}
function sortSizes(values) {
  return Array.from(new Set(values.filter(Boolean))).sort((a, b) => {
    const d = sizeRank(a) - sizeRank(b);
    return d !== 0 ? d : String(a).localeCompare(String(b));
  });
}
function bulletize(raw) {
  const text = normalizeEncoding(raw);
  if (!text) return [];
  const replaced = text
    .replace(/\r\n/g, '\n')
    .replace(/\.\s{2,}/g, '.\n')
    .replace(/\u2022/g, '\n')
    .replace(/\s{2,}/g, '\n');
  return replaced
    .split(/\n+/)
    .map(c => c.replace(/^[-*•\u2022]+/, '').trim())
    .filter(Boolean);
}
function bulletsToHtml(items) {
  if (!items.length) return '';
  return `<ul>\n${items.map(item => `  <li>${item}</li>`).join('\n')}\n</ul>`;
}
const DEFAULT_BULLETS = [
  'Guaranteed product fitment',
  'Exact OEM part in new condition',
  'Easy, No Hassle Returns',
  'Authorized Dealer'
];
function buildBodyHtml(description, features, fitsOn) {
  const htmlParts = [];
  const desc = normalizeEncoding(description);
  const featureBullets = bulletize(features);
  const fitsBullets = bulletize(fitsOn);

  if (desc) htmlParts.push(`<p>${desc}</p>`);
  if (featureBullets.length) { htmlParts.push('<h3>Features</h3>'); htmlParts.push(bulletsToHtml(featureBullets)); }
  if (fitsBullets.length) { htmlParts.push('<h3>Fits On</h3>'); htmlParts.push(bulletsToHtml(fitsBullets)); }

  if (!desc && !featureBullets.length && !fitsBullets.length) {
    htmlParts.push('<h3>Highlights</h3>');
    htmlParts.push(bulletsToHtml(DEFAULT_BULLETS));
  }

  return htmlParts.join('\n');
}
function sanitizeHandleSegment(value) {
  return normalizeEncoding(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
}
function buildHandle(brand, cleanTitle, color) {
  return [brand, cleanTitle, color].map(sanitizeHandleSegment).filter(Boolean).join('-');
}
function priceToString(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (Number.isNaN(num)) return null;
  return num.toFixed(2);
}
function parseCategoryTags(raw) {
  const text = normalizeEncoding(raw);
  if (!text) return [];
  return text.split('>').map(part => part.trim()).filter(Boolean);
}
function normalizeSku(value) {
  const normalized = normalizeEncoding(value);
  return normalized ? normalized.toUpperCase() : '';
}
function hashForFile(input) {
  return crypto.createHash('md5').update(input).digest('hex').slice(0, 10);
}

// ===== Title helpers (brand once + ALL CAPS) =====
function normCompare(s) {
  return normalizeEncoding(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}
function buildBrandRegex(brand) {
  const b = normalizeEncoding(brand).trim();
  if (!b) return null;
  const parts = b.split(/[\s-]+/).filter(Boolean).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = parts.length > 1 ? parts.join('[\\s-]*') : parts[0];
  return new RegExp(`\\b${pattern}\\b`, 'gi');
}
function stripBrandFromTitle(brand, title) {
  const t = normalizeEncoding(title).trim();
  const re = buildBrandRegex(brand);
  if (!re) return t;
  return t.replace(re, '').replace(/\s+/g, ' ').trim();
}
function ensureBrandOnce(brand, title) {
  const b = normalizeEncoding(brand).trim();
  const t = normalizeEncoding(title).trim();
  if (!b) return t;
  if (!t) return b;
  const stripped = stripBrandFromTitle(b, t);
  if (!stripped) return b;
  return `${b} ${stripped}`.replace(/\s+/g, ' ').trim();
}
function buildSmartTitleUpper(brand, cleanTitle, color, sku, hasSizeOption, isGrouped, firstVariantSize) {
  const base = ensureBrandOnce(brand, `${cleanTitle}${color ? ' ' + color : ''}`);
  let t;
  if (hasSizeOption) {
    t = isGrouped ? base : `${base} ${firstVariantSize || ''} - ${sku}`;
  } else {
    t = `${base} - ${sku}`;
  }
  return normalizeEncoding(t).replace(/\s+/g, ' ').trim().toUpperCase();
}

// ===== Apparel vs non-apparel =====
function requiresSize(categoryPath, title = '') {
  const text = `${normalizeEncoding(categoryPath)} ${normalizeEncoding(title)}`.toLowerCase();
  const hints = ['clothing','apparel','wear','shirt','tee','t-shirt','jersey','jacket','hoodie','pant','short','glove','sock','boot','footwear','sweatshirt','pullover','top','bottom'];
  return hints.some(k => text.includes(k));
}
function decideHasSizeOption(requiresSizeFlag, sizeValues) {
  if (requiresSizeFlag) return true;
  if (sizeValues.length === 1 && sizeValues[0] === 'One Size') return false;
  return sizeValues.length > 1;
}

// ===== Shopify GraphQL =====
const STAGED_UPLOADS_CREATE = gql`
  mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }
`;
const PRODUCT_CREATE_MEDIA = gql`
  mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
    productCreateMedia(productId: $productId, media: $media) {
      media { ... on MediaImage { image { url } } }
      userErrors { field message }
    }
  }
`;
const PRODUCT_CREATE_MUTATION = gql`
  mutation productCreate($input: ProductInput!) {
    productCreate(input: $input) {
      product { id handle status title }
      userErrors { field message }
    }
  }
`;
const PRODUCT_UPDATE_MUTATION = gql`
  mutation productUpdate($input: ProductInput!) {
    productUpdate(input: $input) {
      product { id handle status title options { id name values } }
      userErrors { field message }
    }
  }
`;
const PRODUCT_QUERY = gql`
  query productForCsvSync($id: ID!) {
    product(id: $id) {
      id handle title status vendor tags productType
      options { id name values }
      variants(first: 250) {
        edges { node { id sku price compareAtPrice selectedOptions { name value } } }
      }
      media(first: 5) { edges { node { id } } }
    }
  }
`;
const VARIANTS_BULK_UPDATE = gql`
  mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      product { id } productVariants { id sku price } userErrors { field message }
    }
  }
`;
const VARIANTS_BULK_CREATE = gql`
  mutation productVariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) {
      product { id } productVariants { id sku price } userErrors { field message }
    }
  }
`;
const PUBLICATIONS_QUERY = gql`
  query getCsvSyncPublications {
    publications(first: 20) { edges { node { id name } } }
  }
`;
const PUBLISHABLE_PUBLISH = gql`
  mutation publishCsvSyncProduct($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }
`;

// ===== Publish helpers =====
let cachedPublicationIds = null;
async function publishToAllChannels(productId) {
  try {
    if (!cachedPublicationIds) {
      const pubs = await graphClient.request(PUBLICATIONS_QUERY);
      cachedPublicationIds = (pubs.publications?.edges || []).map(e => e.node.id);
    }
    if (!cachedPublicationIds?.length) { writeLog('warn', 'No publications available; skipping publish step.'); return; }
    const input = cachedPublicationIds.map(publicationId => ({ publicationId }));
    const res = await graphClient.request(PUBLISHABLE_PUBLISH, { id: productId, input });
    const errs = res.publishablePublish?.userErrors || [];
    if (errs.length) writeLog('warn', `publishablePublish errors for ${productId}`, JSON.stringify(errs));
    else writeLog('info', `[PUBLISH] Published ${productId} to ${cachedPublicationIds.length} channel(s).`);
  } catch (error) {
    writeLog('warn', `publishablePublish failed for ${productId}: ${error.message}`);
  }
}
async function activateProduct(productId) {
  try {
    const res = await graphClient.request(PRODUCT_UPDATE_MUTATION, { input: { id: productId, status: 'ACTIVE' } });
    const errs = res.productUpdate?.userErrors || [];
    if (errs.length) writeLog('warn', `Failed to set ACTIVE status for ${productId}`, JSON.stringify(errs));
    else writeLog('info', `[PUBLISH] Activated product ${productId}.`);
  } catch (error) {
    writeLog('warn', `Failed to activate product ${productId}: ${error.message}`);
  }
}
async function finalizePublishing(productId, title, dryRun, shouldPublish) {
  if (!shouldPublish) return;
  if (dryRun || !productId) { writeLog('info', `[dry-run] Would activate and publish ${title}`); return; }
  await activateProduct(productId);
  await publishToAllChannels(productId);
}

// ===== Image pipeline =====
async function stagedUploadAndAttach(productId, imagePaths) {
  const seen = new Set();
  for (const imagePath of imagePaths) {
    try {
      if (!fs.existsSync(imagePath)) { writeLog('warn', `Image not found on disk: ${imagePath}`); continue; }
      const filename = path.basename(imagePath);
      if (seen.has(filename)) continue;
      seen.add(filename);

      const stats = await fs.stat(imagePath);
      const stage = await graphClient.request(STAGED_UPLOADS_CREATE, {
        input: [{ filename, mimeType: 'image/jpeg', httpMethod: 'POST', resource: 'IMAGE', fileSize: String(stats.size) }]
      });
      const target = stage.stagedUploadsCreate?.stagedTargets?.[0];
      if (!target) { writeLog('warn', `No staged upload target returned for ${filename}`); continue; }
      const form = new FormData();
      for (const { name, value } of target.parameters || []) form.append(name, value);
      form.append('file', fs.createReadStream(imagePath), { filename, contentType: 'image/jpeg' });
      await axios.post(target.url, form, { headers: form.getHeaders(), maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 90000 });
      const mediaRes = await graphClient.request(PRODUCT_CREATE_MEDIA, {
        productId,
        media: [{ alt: filename.replace(/\.jpg$/i, ''), mediaContentType: 'IMAGE', originalSource: target.resourceUrl }]
      });
      const errs = mediaRes.productCreateMedia?.userErrors || [];
      if (errs.length) writeLog('warn', `productCreateMedia errors for ${filename}`, JSON.stringify(errs));
      else writeLog('info', `Attached image ${filename} to ${productId}`);
      await new Promise(r => setTimeout(r, 150));
    } catch (error) {
      writeLog('warn', `Image upload failed for ${path.basename(imagePath)}: ${error.message}`);
    }
  }
}
async function processImage(url, baseKey, index, cache) {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (cache.has(trimmed)) return cache.get(trimmed);
  try {
    const response = await axios.get(trimmed, { responseType: 'arraybuffer', timeout: 45000 });
    const buffer = Buffer.from(response.data, 'binary');
    const meta = await sharp(buffer).metadata();
    const width = meta.width || 0; const height = meta.height || 0;
    if (!width || !height) { writeLog('warn', `Image missing dimensions for ${trimmed}`); return null; }
    const filename = `${baseKey}-${hashForFile(trimmed)}${index ? `-${index}` : ''}.jpg`;
    const outputPath = path.join(IMAGE_DIR, filename);
    if (width === height) {
      await sharp(buffer).flatten({ background: { r: 255, g: 255, b: 255, alpha: 1 } }).jpeg({ quality: 90 }).toFile(outputPath);
      cache.set(trimmed, outputPath); return outputPath;
    }
    const padding = 250;
    const maxDim = Math.max(width, height);
    const targetSize = maxDim + padding * 2;
    await sharp(buffer)
      .flatten({ background: { r: 255, g: 255, b: 255, alpha: 1 } })
      .extend({
        top: Math.ceil((targetSize - height) / 2),
        bottom: Math.floor((targetSize - height) / 2),
        left: Math.ceil((targetSize - width) / 2),
        right: Math.floor((targetSize - width) / 2),
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      })
      .resize(targetSize, targetSize)
      .jpeg({ quality: 90 })
      .toFile(outputPath);
    cache.set(trimmed, outputPath); return outputPath;
  } catch (error) {
    writeLog('warn', `Failed to process image ${trimmed}: ${error.message}`); return null;
  }
}

// ===== Product mutations =====
async function createProduct(payload, images, dryRun) {
  if (dryRun) {
    writeLog('info', `[dry-run] Would create product ${payload.title} with ${payload.variants.length} variants.`);
    return { productId: null, handle: buildHandle(payload.vendor, payload.cleanTitle, payload.color) };
  }

  const input = {
    title: payload.title,
    vendor: payload.vendor,
    productType: payload.productType,
    descriptionHtml: payload.bodyHtml,
    tags: payload.tags,
    status: payload.status
  };
  if (payload.handle) input.handle = payload.handle;

  if (payload.hasSizeOption) {
    input.options = [{ name: 'Size', values: payload.sizeValues }];
    input.variants = payload.variants.map(v => ({
      sku: v.sku,
      price: v.price,
      compareAtPrice: v.compareAtPrice || undefined,
      options: [v.option1]
    }));
  } else {
    input.variants = payload.variants.map(v => ({
      sku: v.sku,
      price: v.price,
      compareAtPrice: v.compareAtPrice || undefined
    }));
  }

  const res = await graphClient.request(PRODUCT_CREATE_MUTATION, { input });
  const errs = res.productCreate?.userErrors || [];
  if (errs.length) throw new Error(`productCreate failed: ${JSON.stringify(errs)}`);
  const created = res.productCreate.product;
  writeLog('info', `[CREATE] ${payload.title} → ${created.id}`);
  if (images.length) await stagedUploadAndAttach(created.id, images);
  return { productId: created.id, handle: created.handle };
}

async function updateProduct(productId, payload, variantsToUpdate, variantsToCreate, sizeValues, sizeOptionId, dryRun) {
  if (dryRun) {
    writeLog('info', `[dry-run] Would update product ${productId} (${payload.title}) variants update=${variantsToUpdate.length} create=${variantsToCreate.length}`);
    return { productId, handle: buildHandle(payload.vendor, payload.cleanTitle, payload.color) };
  }

  const input = {
    id: productId,
    title: payload.title,
    vendor: payload.vendor,
    productType: payload.productType,
    descriptionHtml: payload.bodyHtml,
    tags: payload.tags,
    status: payload.status
  };

  if (payload.hasSizeOption) {
    const optionInput = sizeOptionId
      ? [{ id: sizeOptionId, name: 'Size', values: sizeValues }]
      : [{ name: 'Size', values: sizeValues }];
    input.options = optionInput;
  }

  const updateRes = await graphClient.request(PRODUCT_UPDATE_MUTATION, { input });
  const updateErrs = updateRes.productUpdate?.userErrors || [];
  if (updateErrs.length) throw new Error(`productUpdate failed: ${JSON.stringify(updateErrs)}`);

  const mapUpdate = (v) => payload.hasSizeOption ? {
    id: v.existing.variantId,
    price: v.price,
    compareAtPrice: v.compareAtPrice || undefined,
    inventoryItem: { sku: v.sku },
    optionValues: sizeOptionId
      ? [{ name: v.option1, optionId: sizeOptionId }]
      : [{ name: v.option1, optionName: 'Size' }]
  } : {
    id: v.existing.variantId,
    price: v.price,
    compareAtPrice: v.compareAtPrice || undefined,
    inventoryItem: { sku: v.sku }
  };

  const mapCreate = (v) => payload.hasSizeOption ? {
    price: v.price,
    compareAtPrice: v.compareAtPrice || undefined,
    inventoryItem: { sku: v.sku },
    optionValues: sizeOptionId
      ? [{ name: v.option1, optionId: sizeOptionId }]
      : [{ name: v.option1, optionName: 'Size' }]
  } : {
    price: v.price,
    compareAtPrice: v.compareAtPrice || undefined,
    inventoryItem: { sku: v.sku }
  };

  if (variantsToUpdate.length) {
    const bulkUpdateRes = await graphClient.request(VARIANTS_BULK_UPDATE, { productId, variants: variantsToUpdate.map(mapUpdate) });
    const errs = bulkUpdateRes.productVariantsBulkUpdate?.userErrors || [];
    if (errs.length) throw new Error(`productVariantsBulkUpdate failed: ${JSON.stringify(errs)}`);
  }
  if (variantsToCreate.length) {
    const bulkCreateRes = await graphClient.request(VARIANTS_BULK_CREATE, { productId, variants: variantsToCreate.map(mapCreate) });
    const errs = bulkCreateRes.productVariantsBulkCreate?.userErrors || [];
    if (errs.length) throw new Error(`productVariantsBulkCreate failed: ${JSON.stringify(errs)}`);
  }

  const handle = updateRes.productUpdate?.product?.handle || null;
  writeLog('info', `[UPDATE] ${payload.title} → ${productId}`);
  return { productId, handle };
}

async function fetchProduct(productId) {
  const res = await graphClient.request(PRODUCT_QUERY, { id: productId });
  return res.product;
}

// ===== Price normalization =====
function normalizePricePair(price, compareAt) {
  const p = typeof price === 'string' ? Number(price) : price;
  const c = typeof compareAt === 'string' ? Number(compareAt) : compareAt;
  const priceStr = Number.isFinite(p) && p > 0 ? p.toFixed(2) : null;
  if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(p) || c <= p) {
    return { price: priceStr, compareAtPrice: null };
  }
  return { price: priceStr, compareAtPrice: c.toFixed(2) };
}

// ===== Per-CSV runner =====
async function runForCsv(absoluteCsv, argv, lightSpeedSkuSet) {
  const SUMMARY_ROWS = [];
  const WARNINGS = [];
  function recordSummary(row) { SUMMARY_ROWS.push(row); }
  function warnMissingSizeLocal(row) {
    const line = `[WARN] Missing size → SKU=${row.sku}, Brand=${row.brand}, Title=${row.cleanTitle}, Color=${row.color}`;
    writeLog('warn', line);
    WARNINGS.push(line);
  }

  const dryRun = argv.dry === true || argv.dry === 'true';
  const shouldPublish = argv.publish === true || argv.publish === 'true';
  const targetStatus = shouldPublish ? 'ACTIVE' : 'DRAFT';
  const processLimitRaw = argv.limit ?? argv.l ?? 0;
  const processLimit = processLimitRaw ? Math.max(0, parseInt(processLimitRaw, 10) || 0) : 0;

  if (!fs.existsSync(absoluteCsv)) { console.error(`CSV file not found: ${absoluteCsv}`); process.exit(1); }

  const csvBase = path.basename(absoluteCsv, path.extname(absoluteCsv));
  const vendor = path.basename(path.dirname(absoluteCsv)) || 'misc';
  const OUT_DIR = path.join(LOG_DIR, vendor, csvBase);
  fs.ensureDirSync(OUT_DIR);

  const prefix = `${csvBase}-${RUN_ID}`;
  const LOG_PATH = path.join(OUT_DIR, `${prefix}.log`);
  const SUMMARY_JSON = path.join(OUT_DIR, `${prefix}.json`);
  const SUMMARY_CSV = path.join(OUT_DIR, `${prefix}.csv`);
  logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });

  writeLog('info', `Run started (dryRun=${dryRun}, publish=${shouldPublish})`);
  if (processLimit) writeLog('info', `Processing limit set to ${processLimit} product groups.`);
  writeLog('info', `Reading CSV: ${absoluteCsv}`);

  const csvContent = await fs.readFile(absoluteCsv, 'utf8');
  const records = parse(csvContent, { columns: true, bom: true, skip_empty_lines: true });
  writeLog('info', `CSV rows loaded: ${records.length}`);
  writeLog('info', `LightSpeed SKUs available (from run preload): ${lightSpeedSkuSet.size}`);

  writeLog('info', 'Loading Shopify variants from Redis cache (fetchShopifyDataCache)...');
  let shopifyCache = await fetchShopifyDataCache();
  if (shopifyCache && typeof shopifyCache === 'object' && 'productCount' in shopifyCache) {
    writeLog('info', `Cache primed (variants cached: ${shopifyCache.productCount}). Reloading cache...`);
    shopifyCache = await fetchShopifyDataCache();
  }
  if (!shopifyCache || Array.isArray(shopifyCache)) { writeLog('error', 'Unexpected cache payload from fetchShopifyDataCache(). Expected object keyed by SKU.'); logStream.end(); process.exit(1); }

  const shopifySkuMap = new Map();
  for (const v of Object.values(shopifyCache)) {
    const sku = (v?.sku || '').trim().toUpperCase();
    if (!sku) continue;
    shopifySkuMap.set(sku, {
      productId: v.productId, variantId: v.variantId, status: v.status,
      productTitle: v.productTitle, tags: v.tags, price: v.price,
      inventory: v.inventory, inventoryDetails: v.inventoryDetails
    });
  }
  writeLog('info', `Loaded ${shopifySkuMap.size} SKUs from cache.`);

  // Group rows by Brand + Clean Title + Color
  const groups = new Map();
  for (const record of records) {
    const sku = normalizeEncoding(record.ID || record.SKU || record.sku);
    const skuKey = normalizeSku(sku);
    const brand = normalizeEncoding(record.Brand);
    const cleanTitle = normalizeEncoding(record['Clean Title'] || record.CleanTitle);
    const color = normalizeEncoding(record.Color);
    const categoryPath = record['Product Type (Category)'];
    const description = record.Description;
    const features = record.Features;
    const fitsOn = record['Fits On'];

    const sizeIsRequired = requiresSize(categoryPath, cleanTitle);
    let size = normalizeSize(record.Size || record.size);
    if (!sku) { writeLog('warn', 'Skipping row without SKU'); continue; }

    if (!size) {
      if (sizeIsRequired) {
        warnMissingSizeLocal({ sku, brand, cleanTitle, color });
        continue;
      } else {
        size = 'One Size';
      }
    }

    if (!lightSpeedSkuSet.has(skuKey)) {
      writeLog('info', `[SKIP] Missing in LightSpeed → SKU=${sku}`);
      recordSummary({ sku, action: 'skipped-no-lightspeed', productId: '', variantId: '', handle: '', status: 'no-lightspeed-match', published: false });
      continue;
    }

    const key = [brand, cleanTitle, color].join('||');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      raw: record, sku, brand, cleanTitle, color, size,
      description, features, fitsOn,
      categoryPath,
      price: record['Sale Price'] ? record['Sale Price'] : record.Price,
      compareAt: record['Sale Price'] ? record.Price : null,
      imageUrls: [
        record['URL Image 1'], record['URL Image 2'], record['URL Image 3'],
        record['URL Image 4'], record['URL Image 5'], record['URL Image 6'], record['URL Image 7']
      ].filter(Boolean),
      url: record.URL
    });
  }

  writeLog('info', `Grouped into ${groups.size} product families`);

  const imageCache = new Map();
  let processedCount = 0;

  for (const [key, rows] of groups.entries()) {
    if (processLimit && processedCount >= processLimit) { writeLog('info', `Reached process limit ${processLimit}; stopping.`); break; }

    const [brand, cleanTitle, color] = key.split('||');

    // Group-level ACTIVE guard: if ANY SKU in the group is ACTIVE, skip whole group
    let groupHasActive = false;
    for (const r of rows) {
      const existing = shopifySkuMap.get(String(r.sku).trim().toUpperCase());
      if (existing && String(existing.status).toUpperCase() === 'ACTIVE') { groupHasActive = true; break; }
    }
    if (groupHasActive) {
      writeLog('info', `[SKIP GROUP] Product already ACTIVE in Shopify → ${brand} ${cleanTitle} ${color}`);
      recordSummary({ sku: rows.map(r => r.sku).join('|'), action: 'skipped-group-active', productId: (shopifySkuMap.get(String(rows[0].sku).toUpperCase())||{}).productId || '', variantId: '', handle: '', status: 'ACTIVE', published: false });
      continue;
    }

    const sortedVariants = rows
      .map(row => {
        const p = priceToString(row.price);
        const c = priceToString(row.compareAt);
        const pair = normalizePricePair(p, c);
        return ({
          sku: row.sku,
          size: row.size,
          price: pair.price,
          compareAtPrice: pair.compareAtPrice,
          imageUrls: row.imageUrls,
          description: row.description, features: row.features, fitsOn: row.fitsOn,
          categoryPath: row.categoryPath, url: row.url
        });
      })
      .filter(v => v.price)
      .sort((a, b) => sizeRank(a.size) - sizeRank(b.size));

    if (!sortedVariants.length) { writeLog('warn', `No priced variants for ${brand} ${cleanTitle} ${color}`); continue; }

    const variantsToProcess = [];
    const candidateProductIds = new Set();

    for (const v of sortedVariants) {
      const existing = shopifySkuMap.get(String(v.sku).trim().toUpperCase());
      if (existing) { candidateProductIds.add(existing.productId); variantsToProcess.push({ ...v, existing }); }
      else { variantsToProcess.push({ ...v, existing: null }); }
    }

    if (!variantsToProcess.length) { writeLog('info', `All SKUs processed for ${brand} ${cleanTitle} ${color}, skipping group.`); continue; }
    if (candidateProductIds.size > 1) { writeLog('warn', `Conflicting product IDs for ${brand} ${cleanTitle} ${color}; skipping to avoid duplicates.`); continue; }

    const baseDescription = variantsToProcess[0].description;
    const baseFeatures = variantsToProcess[0].features;
    const baseFitsOn = variantsToProcess[0].fitsOn;
    const categoryTags = parseCategoryTags(variantsToProcess[0].categoryPath);
    const tagsSet = new Set([...categoryTags, 'BRP'].filter(Boolean));

    const claudeHtml = await generateDescription({
      name: cleanTitle,
      brand,
      sku: variantsToProcess[0].sku,
      productType: categoryTags.slice(-1)[0] || '',
      price: variantsToProcess[0].price,
      description: baseDescription,
      features: baseFeatures,
      fitsOn: baseFitsOn
    });
    if (claudeHtml) {
      console.log(`\n---- GENERATED DESCRIPTION START [${variantsToProcess[0].sku}] ----\n${claudeHtml}\n---- GENERATED DESCRIPTION END ----\n`);
    }
    const bodyHtml = claudeHtml ?? buildBodyHtml(baseDescription, baseFeatures, baseFitsOn);
    if (brand) tagsSet.add(brand);

    const sizeValues = sortSizes(variantsToProcess.map(v => v.size));
    const sizeRequired = requiresSize(variantsToProcess[0].categoryPath, cleanTitle);
    const hasSizeOption = decideHasSizeOption(sizeRequired, sizeValues);
    const isGrouped = hasSizeOption && sizeValues.length > 1;

    const firstVariant = variantsToProcess[0];
    const titleUpper = buildSmartTitleUpper(brand, cleanTitle, color, firstVariant.sku, hasSizeOption, isGrouped, firstVariant.size);

    const handle = buildHandle(brand, cleanTitle, color);
    const productPayload = {
      brand, cleanTitle, color, title: titleUpper, handle,
      vendor: brand,
      productType: categoryTags.slice(-1)[0] || '',
      bodyHtml,
      tags: Array.from(tagsSet),
      status: targetStatus,
      sizeValues,
      hasSizeOption,
      variants: variantsToProcess.map(v => ({
        sku: v.sku,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
        option1: v.size
      }))
    };

    // images
    const allImages = new Set();
    for (const v of variantsToProcess) for (const url of v.imageUrls) if (url) allImages.add(url);

    const baseKey = handle || `${brand}-${cleanTitle}-${color}`;
    const processedImages = [];
    let idx = 0;
    for (const url of allImages) {
      const imagePath = await processImage(url, baseKey, idx, imageCache);
      if (imagePath) processedImages.push(imagePath);
      idx += 1;
    }

    const productId = Array.from(candidateProductIds)[0] || null;
    try {
      if (!productId) {
        const result = await createProduct(productPayload, processedImages, dryRun);
        recordSummary({ sku: variantsToProcess.map(v => v.sku).join('|'), action: dryRun ? 'dry-create' : 'created', productId: result.productId, variantId: '', handle: result.handle, status: targetStatus, published: shouldPublish && !dryRun });
        await finalizePublishing(result.productId, productPayload.title, dryRun, shouldPublish);
      } else {
        const product = await fetchProduct(productId);
        let sizeOptionId = null;
        if (productPayload.hasSizeOption) {
          for (const option of product.options || []) {
            if ((option.name || '').toLowerCase() === 'size') { sizeOptionId = option.id; break; }
          }
        }

        // Non-apparel single: never create new variants
        const blockCreateForSingle = !productPayload.hasSizeOption;

        const variantsToUpdate = [];
        const variantsToCreate = [];
        for (const v of variantsToProcess) {
          if (v.existing && v.existing.variantId) {
            variantsToUpdate.push({
              existing: v.existing,
              sku: v.sku,
              option1: v.size,
              price: v.price,
              compareAtPrice: v.compareAtPrice
            });
          } else if (!blockCreateForSingle) {
            variantsToCreate.push({
              sku: v.sku,
              option1: v.size,
              price: v.price,
              compareAtPrice: v.compareAtPrice
            });
          } else {
            writeLog('info', `[SKIP] Not creating new variant for non-apparel single product → SKU=${v.sku}`);
          }
        }

        const result = await updateProduct(productId, productPayload, variantsToUpdate, variantsToCreate, sizeValues, sizeOptionId, dryRun);
        if (!dryRun && processedImages.length) await stagedUploadAndAttach(productId, processedImages);
        recordSummary({ sku: variantsToProcess.map(v => v.sku).join('|'), action: dryRun ? 'dry-update' : 'updated', productId: result.productId, variantId: variantsToUpdate.map(v => v.existing?.variantId).filter(Boolean).join('|'), handle: result.handle, status: targetStatus, published: shouldPublish && !dryRun });
        await finalizePublishing(result.productId, productPayload.title, dryRun, shouldPublish);
      }
      processedCount += 1;
    } catch (error) {
      writeLog('error', `Failed processing ${brand} ${cleanTitle} ${color}: ${error.message}`);
      writeLog('error', error.stack);
      recordSummary({ sku: variantsToProcess.map(v => v.sku).join('|'), action: 'error', productId: productId || '', variantId: '', handle: '', status: 'error', error: error.message, published: false });
    }
  }

  await fs.writeJson(SUMMARY_JSON, { runId: RUN_ID, timestamp: new Date().toISOString(), dryRun, publish: shouldPublish, processedCount, groups: SUMMARY_ROWS }, { spaces: 2 });

  const csvLines = ['sku,action,productId,variantId,handle,status,published'];
  for (const row of SUMMARY_ROWS) {
    csvLines.push([
      row.sku, row.action, row.productId || '', row.variantId || '', row.handle || '', row.status || '', typeof row.published === 'boolean' ? String(row.published) : ''
    ].map(value => {
      const str = value === undefined || value === null ? '' : String(value);
      return str.includes(',') ? `"${str.replace(/"/g, '""')}"` : str;
    }).join(','));
  }
  await fs.writeFile(SUMMARY_CSV, csvLines.join(os.EOL), 'utf8');

  writeLog('info', `Summary written to JSON: ${SUMMARY_JSON}`);
  writeLog('info', `Summary written to CSV:  ${SUMMARY_CSV}`);
  writeLog('info', `Log file:               ${LOG_PATH}`);
  if (logStream) logStream.end();
}

// ===== Batch wrapper =====
async function run() {
  const argv = minimist(process.argv.slice(2));

  const paths = new Set();

  const single = argv.file || argv.f;
  if (single) {
    if (Array.isArray(single)) single.forEach(p => paths.add(path.resolve(process.cwd(), p)));
    else paths.add(path.resolve(process.cwd(), single));
  }

  if (argv.files) {
    String(argv.files).split(',').map(s => s.trim()).filter(Boolean).forEach(p => paths.add(path.resolve(process.cwd(), p)));
  }

  if (argv.dir) {
    const dirAbs = path.resolve(process.cwd(), argv.dir);
    if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
      console.error(`--dir path not found or not a directory: ${dirAbs}`);
      process.exit(1);
    }
    const entries = await fs.readdir(dirAbs);
    for (const name of entries) if (name.toLowerCase().endsWith('.csv')) paths.add(path.join(dirAbs, name));
  }

  if (paths.size === 0) paths.add(path.join(ROOT, 'data', 'brp', 'ski-doo.csv'));

  const csvs = Array.from(paths);
  for (const p of csvs) if (!fs.existsSync(p)) { console.error(`CSV not found: ${p}`); process.exit(1); }

  console.log('Fetching LightSpeed catalog once for this run...');
  const lightSpeedData = await fetchLightSpeedData();
  const lightSpeedSkuSet = new Set(
    (lightSpeedData || [])
      .map(item => normalizeSku(item?.PartNumber || item?.partNumber || item?.SKU || item?.sku))
      .filter(Boolean)
  );
  console.log(`[LS] Fetched ${lightSpeedData.length} LightSpeed records (${lightSpeedSkuSet.size} unique SKUs).`);
  if (!lightSpeedSkuSet.size) {
    console.error('[LS] No LightSpeed SKUs available; aborting batch.');
    process.exit(1);
  }

  let totalProcessed = 0;
  for (const absoluteCsv of csvs) {
    try {
      await runForCsv(absoluteCsv, argv, lightSpeedSkuSet);
      totalProcessed++;
    } catch (err) {
      console.error(`[BATCH] Failed ${absoluteCsv}: ${err.message}`);
    }
  }

  console.log(`[BATCH] Completed ${totalProcessed}/${csvs.length} CSV(s).`);
}

run().catch(error => {
  writeLog('error', `Fatal error: ${error.message}`);
  writeLog('error', error.stack || '');
  if (logStream) logStream.end();
  process.exit(1);
});


