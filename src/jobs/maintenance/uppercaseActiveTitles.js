'use strict';

const path = require('path');
const minimist = require('minimist');
const { GraphQLClient, gql } = require('graphql-request');

require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const API_VERSION = '2025-01';

if (!SHOPIFY_STORE || !SHOPIFY_TOKEN) {
  console.error('Missing SHOPIFY_STORE or SHOPIFY_ACCESS_TOKEN environment variables.');
  process.exit(1);
}

const SHOPIFY_GRAPHQL = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`;
const graphClient = new GraphQLClient(SHOPIFY_GRAPHQL, {
  headers: { 'X-Shopify-Access-Token': SHOPIFY_TOKEN }
});

const QUERY_PRODUCTS = gql`
  query productsByStatus($query: String!, $cursor: String) {
    products(first: 100, after: $cursor, query: $query) {
      edges {
        cursor
        node { id title status handle }
      }
      pageInfo { hasNextPage }
    }
  }
`;

const MUTATION_UPDATE_TITLE = gql`
  mutation productUpdate($input: ProductInput!) {
    productUpdate(input: $input) {
      product { id title status }
      userErrors { field message }
    }
  }
`;

function toUpperTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim().toUpperCase();
}

async function run() {
  const argv = minimist(process.argv.slice(2));
  const dryRun = argv.dry === true || argv.dry === 'true';
  const limit = argv.limit ? Math.max(0, parseInt(argv.limit, 10) || 0) : 0;

  const query = 'status:active';
  let cursor = null;
  let processed = 0;
  let updated = 0;
  let skipped = 0;

  console.log(`Fetching ACTIVE products (dryRun=${dryRun})...`);

  while (true) {
    const res = await graphClient.request(QUERY_PRODUCTS, { query, cursor });
    const edges = res.products?.edges || [];
    if (!edges.length) break;

    for (const edge of edges) {
      if (limit && processed >= limit) break;

      const p = edge.node;
      processed += 1;

      const upper = toUpperTitle(p.title);
      if (!upper || upper === p.title) {
        skipped += 1;
        continue;
      }

      if (dryRun) {
        console.log(`[dry-run] ${p.handle || p.id}: "${p.title}" -> "${upper}"`);
        updated += 1;
      } else {
        const updateRes = await graphClient.request(MUTATION_UPDATE_TITLE, { input: { id: p.id, title: upper } });
        const errs = updateRes.productUpdate?.userErrors || [];
        if (errs.length) {
          console.warn(`Failed update ${p.handle || p.id}: ${JSON.stringify(errs)}`);
        } else {
          console.log(`Updated ${p.handle || p.id}: "${p.title}" -> "${upper}"`);
          updated += 1;
        }
        // simple throttle to avoid rate limits
        await new Promise(r => setTimeout(r, 150));
      }
    }

    if (limit && processed >= limit) break;
    if (!res.products?.pageInfo?.hasNextPage) break;
    cursor = edges[edges.length - 1].cursor;
  }

  console.log(`Done. Processed=${processed} Updated=${updated} Skipped=${skipped}`);
}

run().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
