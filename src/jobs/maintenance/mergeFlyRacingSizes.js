'use strict';
/**
 * Merge Fly Racing products into a Combined Listing (parent + child products) using combinedListingUpdate.
 *
 * WHAT THIS DOES
 * - Groups active products (vendor: "Fly Racing") into families by base title (title - size - trailing SKU).
 * - Picks the oldest product as the PARENT.
 * - Adds the rest as CHILDREN with one option: size.
 * - Updates the Combined Listing title (and the product title) to a normalized parent title:
 *     remove size + trailing SKU, strip dangling "SZ"/"SIZE" at end, prefix "FLY RACING" if missing.
 * - Dedupes: skips children already attached and skips sizes already present.
 *
 * SAFE TESTING
 * - Dry-run by default. Add --write to actually call mutations.
 * - Limit to only the first N parent families with --families=N (no limit on number of children).
 *
 * Examples:
 *   node mergeFlyRacingCombined.js --families=10 --limit=999999          # dry-run
 *   node mergeFlyRacingCombined.js --families=10 --limit=999999 --write  # apply
 */

const path = require('path');
const fs = require('fs-extra');
const minimist = require('minimist');
const { GraphQLClient, gql } = require('graphql-request');

require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

/* -------------------- Setup -------------------- */
const { SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN } = process.env;
if (!SHOPIFY_STORE || !SHOPIFY_ACCESS_TOKEN) {
  throw new Error('Missing SHOPIFY_STORE or SHOPIFY_ACCESS_TOKEN in .env');
}

const API_VER = '2025-01';
const client = new GraphQLClient(
  `https://${SHOPIFY_STORE}/admin/api/${API_VER}/graphql.json`,
  { headers: { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN } }
);

const argv = minimist(process.argv.slice(2));
const DRY_RUN    = !argv.write;
const PAGE_SIZE  = Number(argv.page)     || 200;
const LIMIT      = Number(argv.limit)    || 999999;
const FAMILY_CAP = Number(argv.families) || null;
const SLEEP_MS   = 250;
const wait       = (ms) => new Promise(r => setTimeout(r, ms));

const LOG_DIR = path.join(__dirname, '../../../logs/merge');
fs.ensureDirSync(LOG_DIR);

/* -------------------- Size helpers -------------------- */
const SIZE_ORDER = [
  'XXS','XS','S','M','L','XL','2XL','3XL','4XL','5XL',
  '22','24','26','28','29','30','31','32','33','34','36','38','40','42','44',
  'YS','YM','YL','YXL'
];
const SIZE_RANK = new Map(SIZE_ORDER.map((v, i) => [v, i]));
const ALIAS     = { SM:'S', MD:'M', LG:'L', '2X':'2XL', '3X':'3XL', XXL:'2XL', XXXL:'3XL' };

function parseSizeFromTitle(title) {
  if (!title) return null;
  const t = String(title).toUpperCase();
  const m = t.match(/\b(XXS|XS|SM|S|MD|M|LG|L|XL|XXL|2X|2XL|3X|3XL|4X|4XL|5X|5XL|YS|YM|YL|YXL|2[2-9]|3[0-8]|40|42|44)\b/);
  if (!m) return null;
  const raw = m[1];
  return ALIAS[raw] || raw;
}

// remove trailing " - <SKU>" (SKU may include A-Z/0-9/._-)
function stripTrailingSku(title) {
  return (title || '').replace(/\s*-\s*[A-Z0-9._-]+$/i, '').trim();
}

// remove dangling "SZ"/"SIZE" at the very end
function stripTrailingSz(text) {
  return (text || '').replace(/[,\-_/]*\s*\b(?:SZ|SIZE)\b\s*$/i, '').trim();
}

// base name: remove trailing SKU, remove one size token, normalize spaces, strip dangling SZ/SIZE
function baseName(title) {
  const noSku = stripTrailingSku(title);
  const size  = parseSizeFromTitle(noSku);
  let out = noSku;
  if (size) {
    const re = new RegExp(`\\b${size.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    out = noSku.replace(re, '').replace(/\s{2,}/g, ' ').trim();
  }
  return stripTrailingSz(out);
}

function sizeRank(a, b) {
  const ra = SIZE_RANK.has(a) ? SIZE_RANK.get(a) : 999;
  const rb = SIZE_RANK.has(b) ? SIZE_RANK.get(b) : 999;
  return ra - rb || String(a).localeCompare(String(b));
}

/* -------------------- GraphQL -------------------- */

// Pull Fly Racing products, with current combined-listing children for dedupe
const Q_FLY_PRODUCTS = gql`
  query FlyRacingProducts($cursor: String, $first: Int!) {
    products(
      first: $first
      after: $cursor
      query: "vendor:'Fly Racing' status:active"
    ) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id handle title createdAt status vendor productType
          options(first: 3) { id name values }
          variants(first: 5) {
            edges { node { id title sku selectedOptions { name value } } }
          }
          combinedListing {
            combinedListingChildren(first: 250) {
              nodes {
                product { id handle }
                parentVariant { selectedOptions { name value } }
              }
            }
          }
        }
      }
    }
  }
`;

// Update product core fields (we only use it here to update the parent title)
const M_PRODUCT_UPDATE = gql`
  mutation productUpdate($input: ProductInput!) {
    productUpdate(input: $input) {
      product { id handle title status }
      userErrors { field message }
    }
  }
`;

// The star: Combined Listings
const M_COMBINED_LISTING_UPDATE = gql`
  mutation combinedListingUpdate(
    $parentProductId: ID!,
    $productsAdded: [ChildProductRelationInput!],
    $productsEdited: [ChildProductRelationInput!],
    $productsRemovedIds: [ID!],
    $optionsAndValues: [OptionAndValueInput!],
    $title: String
  ) {
    combinedListingUpdate(
      parentProductId: $parentProductId,
      productsAdded: $productsAdded,
      productsEdited: $productsEdited,
      productsRemovedIds: $productsRemovedIds,
      optionsAndValues: $optionsAndValues,
      title: $title
    ) {
      product {
        id
        combinedListing {
          combinedListingChildren(first: 250) {
            nodes {
              product { id handle }
              parentVariant { selectedOptions { name value } }
            }
          }
        }
      }
      userErrors { code field message }
    }
  }
`;

/* -------------------- Retry wrapper -------------------- */

async function callWithRetry(requestFn, vars, label = 'call', maxRetries = 5) {
  let attempt = 0;
  while (true) {
    try {
      return await requestFn(vars);
    } catch (e) {
      const code = e?.response?.errors?.[0]?.extensions?.code;
      console.error(`Error in ${label}:`, JSON.stringify(e?.response?.errors || e.message || e, null, 2));
      if (code === 'THROTTLED' && attempt < maxRetries) {
        const waitMs = 1000 * Math.pow(2, attempt);
        console.warn(`THROTTLED on ${label}. Retrying in ${waitMs}ms...`);
        await wait(waitMs);
        attempt++;
        continue;
      }
      throw e;
    }
  }
}

/* -------------------- Fetch & group -------------------- */

async function fetchAllFlyRacing() {
  let cursor = null, products = [], page = 1;
  while (products.length < LIMIT) {
    const res = await callWithRetry(
      (vars) => client.request(Q_FLY_PRODUCTS, vars),
      { cursor, first: PAGE_SIZE },
      'Q_FLY_PRODUCTS'
    );
    const { edges, pageInfo } = res.products;
    products.push(...edges.map(e => e.node));
    console.log(`Fetched page ${page}, total: ${products.length}`);
    if (!pageInfo.hasNextPage) break;
    cursor = pageInfo.endCursor;
    page++;
    await wait(SLEEP_MS);
  }
  return products.slice(0, LIMIT);
}

function groupIntoFamilies(products) {
  const families = {};
  const skipped  = [];
  for (const p of products) {
    // If product already has multiple options (e.g., Size + Color), skip this approach.
    if ((p.options?.length || 0) > 1) {
      skipped.push({ id: p.id, handle: p.handle, title: p.title, reason: 'multi-option' });
      continue;
    }
    // Restrict to those with a detectable size token
    const size = parseSizeFromTitle(stripTrailingSku(p.title));
    if (!size) {
      skipped.push({ id: p.id, handle: p.handle, title: p.title, reason: 'no-size' });
      continue;
    }
    const bn  = baseName(p.title);
    const key = `Fly Racing::${(p.productType || '').toLowerCase()}::${bn.toLowerCase()}`;
    if (!families[key]) families[key] = [];
    families[key].push({ ...p, _parsedSize: size, _baseName: bn });
  }
  return { families, skipped };
}

function pickParent(family) {
  return family.slice().sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))[0];
}

/* -------------------- Main -------------------- */

async function run() {
  console.log(`\n=== Fly Racing → Combined Listings (dryRun=${DRY_RUN}) ===`);
  console.log(`Store: ${SHOPIFY_STORE}`);
  if (FAMILY_CAP) console.log(`Limiting to ${FAMILY_CAP} multi-size families...`);

  // logs
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonLog = path.join(LOG_DIR, `combined-preview-${ts}.json`);
  const csvLog  = path.join(LOG_DIR, `combined-preview-${ts}.csv`);

  // fetch + group
  const products = await fetchAllFlyRacing();
  console.log(`Fetched ${products.length} Fly Racing products`);
  const { families, skipped: skippedGlobal } = groupIntoFamilies(products);

  const preview = [];
  const csvRows = [];
  const skipped = [...skippedGlobal];

  let processedFamilies = 0;

  for (const [familyKey, family] of Object.entries(families)) {
    if (family.length === 1) {
      const only = family[0];
      skipped.push({ familyKey, id: only.id, handle: only.handle, reason: 'single-size' });
      continue;
    }
    if (FAMILY_CAP && processedFamilies >= FAMILY_CAP) {
      console.log(`Reached family cap (${FAMILY_CAP}). Stopping.`);
      break;
    }
    processedFamilies++;

    // parent & children
    const parent   = pickParent(family);
    const children = family.filter(p => p.id !== parent.id);

    // normalized title for the combined listing
    let combinedTitle = baseName(parent.title);
    if (!/^FLY RACING\b/i.test(combinedTitle)) combinedTitle = `FLY RACING ${combinedTitle}`;

    // sizes in this family
    const familySizes = Array.from(new Set(family.map(p => p._parsedSize).filter(Boolean))).sort(sizeRank);

    // existing combined-listing children (for dedupe)
    const existingChildIds = new Set(
      (parent.combinedListing?.combinedListingChildren?.nodes || []).map(n => n.product?.id).filter(Boolean)
    );
    const existingSizeValues = new Set(
      (parent.combinedListing?.combinedListingChildren?.nodes || [])
        .map(n => (n.parentVariant?.selectedOptions || []).find(o => (o.name || '').toLowerCase() === 'size')?.value)
        .filter(Boolean)
    );

    // children to add (skip already attached)
    const productsAdded = [];
    for (const child of children) {
      if (existingChildIds.has(child.id)) continue; // already attached
      const sz = child._parsedSize;
      if (!sz) continue;
      productsAdded.push({
        childProductId: child.id,
        selectedParentOptionValues: [{ name: 'size', value: sz }]
      });
    }

    // optionsAndValues must include all sizes present/expected
    const allSizes = Array.from(new Set([...existingSizeValues, ...familySizes])).sort(sizeRank);
    const optionsAndValues = [{ name: 'size', values: allSizes }];

    // preview row
    preview.push({
      familyKey,
      parent: { id: parent.id, handle: parent.handle, oldTitle: parent.title, combinedTitle },
      sizes: allSizes,
      willAddCount: productsAdded.length,
      alreadyLinkedCount: existingChildIds.size
    });
    csvRows.push([
      `"${familyKey.replace(/"/g,'""')}"`,
      parent.handle,
      `"${combinedTitle.replace(/"/g,'""')}"`,
      `"${allSizes.join('|')}"`,
      productsAdded.length,
      existingChildIds.size
    ].join(','));

    // Apply?
    if (DRY_RUN) continue;

    // Update the parent product title (to match the combined listing title)
    await callWithRetry(
      (vars) => client.request(M_PRODUCT_UPDATE, vars),
      { input: { id: parent.id, title: combinedTitle } },
      'M_PRODUCT_UPDATE:parentTitle'
    );
    await wait(SLEEP_MS);

    // combined listing update
    const res = await callWithRetry(
      (vars) => client.request(M_COMBINED_LISTING_UPDATE, vars),
      {
        parentProductId: parent.id,
        productsAdded: productsAdded.length ? productsAdded : null,
        productsEdited: null,
        productsRemovedIds: null,
        optionsAndValues,
        title: combinedTitle
      },
      'M_COMBINED_LISTING_UPDATE'
    );
    const errs = res.combinedListingUpdate?.userErrors || [];
    if (errs.length) {
      console.warn('⚠️ combinedListingUpdate userErrors:', JSON.stringify(errs, null, 2));
    } else {
      console.log(`✅ Combined listing updated: ${parent.handle} (sizes: ${allSizes.join(', ')})`);
    }
    await wait(SLEEP_MS);
  }

  // write logs
  await fs.writeJson(jsonLog, { preview, skipped }, { spaces: 2 });
  const csvContent = [
    'familyKey,parentHandle,combinedTitle,sizes,childrenAdded,childrenAlreadyLinked',
    ...csvRows
  ].join('\n');
  await fs.writeFile(csvLog, csvContent, 'utf8');

  console.log(`\nPreview JSON: ${jsonLog}`);
  console.log(`Preview CSV : ${csvLog}`);
  console.log(DRY_RUN ? 'Dry run complete. No changes made.' : 'Apply complete.');
}

run().catch(err => {
  console.error('❌ Error:', err.response?.errors || err.message || err);
  process.exit(1);
});
