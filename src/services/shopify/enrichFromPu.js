// src/services/shopify/syncPuToShopify.js
'use strict';

const { GraphQLClient, gql } = require('graphql-request');
const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
require('dotenv').config();

const API_VER = '2025-01';
const SHOPIFY_GRAPHQL = `https://${process.env.SHOPIFY_STORE}/admin/api/${API_VER}/graphql.json`;

const client = new GraphQLClient(SHOPIFY_GRAPHQL, {
  headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN }
});

const Q_PRODUCT_BY_SKU = gql`
  query getProductBySku($query: String!) {
    products(first: 1, query: $query) {
      edges {
        node {
          id
          title
          status
          vendor
          tags
          media(first: 250) { edges { node { id } } }
          variants(first: 10) {
            edges { node { id sku } }
          }
        }
      }
    }
  }
`;

const M_PRODUCT_UPDATE = gql`
  mutation productUpdate($input: ProductInput!) {
    productUpdate(input: $input) {
      product { id title status vendor tags }
      userErrors { field message }
    }
  }
`;

const M_VARIANTS_BULK_UPDATE = gql`
  mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      product { id }
      productVariants { id sku price }
      userErrors { field message }
    }
  }
`;

const Q_PUBLICATIONS = gql`
  query {
    publications(first: 25) { edges { node { id name } } }
  }
`;

const M_PUBLISH_TO_CHANNELS = gql`
  mutation publishablePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }
`;

const M_STAGED_UPLOADS_CREATE = gql`
  mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets {
        url
        resourceUrl
        parameters { name value }
      }
      userErrors { field message }
    }
  }
`;

const M_PRODUCT_CREATE_MEDIA = gql`
  mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
    productCreateMedia(productId: $productId, media: $media) {
      media { ... on MediaImage { image { url } } }
      userErrors { field message }
    }
  }
`;

const M_PRODUCT_DELETE_MEDIA = gql`
  mutation productDeleteMedia($productId: ID!, $mediaIds: [ID!]!) {
    productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
      deletedMediaIds
      userErrors { field message }
    }
  }
`;

async function publishToAllChannels(productId) {
  const pubs = await client.request(Q_PUBLICATIONS);
  const edges = pubs.publications?.edges || [];
  if (!edges.length) return;

  const input = edges.map(e => ({ publicationId: e.node.id }));
  const res = await client.request(M_PUBLISH_TO_CHANNELS, { id: productId, input });
  const errs = res.publishablePublish?.userErrors || [];
  if (errs.length) console.warn('⚠️ publishablePublish errors:', errs);
  else console.log('✅ Published to all sales channels');
}

async function deleteAllMedia(product) {
  const mediaIds = (product.media?.edges || []).map(e => e.node.id).filter(Boolean);
  if (!mediaIds.length) return 0;

  const del = await client.request(M_PRODUCT_DELETE_MEDIA, {
    productId: product.id,
    mediaIds
  });

  const errs = del.productDeleteMedia?.userErrors || [];
  if (errs.length) {
    console.warn('⚠️ productDeleteMedia errors:', errs);
    return 0;
  }

  console.log(`🗑️ Deleted ${mediaIds.length} existing media`);
  return mediaIds.length;
}

async function stagedUploadAndAttach(productId, imagePaths = []) {
  for (const imagePath of imagePaths) {
    if (!fs.existsSync(imagePath)) {
      console.warn(`⚠️ Image not found: ${imagePath}`);
      continue;
    }

    const filename = path.basename(imagePath);
    const stats = await fs.stat(imagePath);
    const fileSize = stats.size.toString();

    const stage = await client.request(M_STAGED_UPLOADS_CREATE, {
      input: [{
        filename,
        mimeType: 'image/jpeg',
        resource: 'IMAGE',
        httpMethod: 'POST',
        fileSize
      }]
    });

    const target = stage.stagedUploadsCreate?.stagedTargets?.[0];
    if (!target) {
      console.warn('⚠️ No staged upload target for', filename);
      continue;
    }

    const form = new FormData();
    for (const { name, value } of (target.parameters || [])) form.append(name, value);
    form.append('file', fs.createReadStream(imagePath), { filename, contentType: 'image/jpeg' });

    await axios.post(target.url, form, {
      headers: form.getHeaders(),
      maxContentLength: Infinity,
      maxBodyLength: Infinity
    });

    const attach = await client.request(M_PRODUCT_CREATE_MEDIA, {
      productId,
      media: [{
        alt: filename.replace(/\.jpg$/i, ''),
        mediaContentType: 'IMAGE',
        originalSource: target.resourceUrl
      }]
    });

    const errs = attach.productCreateMedia?.userErrors || [];
    if (errs.length) console.warn('⚠️ productCreateMedia errors:', errs);
    else console.log(`🖼️ Attached image: ${filename}`);

    await new Promise(r => setTimeout(r, 250));
  }
}

async function syncPuToShopify(item, processedImages = []) {
  const payload = item?._puPayload || {};
  const sku = (item?.sku || payload?.variant?.sku || '').trim();
  if (!sku) throw new Error('syncPuToShopify: missing sku');

  // Find Shopify product by SKU
  const r = await client.request(Q_PRODUCT_BY_SKU, { query: `sku:${sku}` });
  const product = r.products?.edges?.[0]?.node;

  if (!product) {
    console.log(`↪︎ Skip ${sku} (not found in Shopify)`);
    return { applied: false, reason: 'NOT_FOUND_IN_SHOPIFY', productId: null };
  }

  const status = String(product.status || '').toUpperCase();
  console.log(`\n🔄 PU Sync | sku=${sku} | product=${product.id} | shopifyStatus=${status}`);

  // ✅ YOUR RULE: apply ONLY if Shopify product is DRAFT
  if (status !== 'DRAFT') {
    console.log(`↪︎ Skip ${sku} (Shopify status is ${status}, only DRAFT allowed)`);
    return { applied: false, reason: `SHOPIFY_STATUS_${status}`, productId: product.id };
  }

  // 1) Replace images (so Shopify ends with exactly XML images)
  await deleteAllMedia(product);
  if (processedImages?.length) {
    await stagedUploadAndAttach(product.id, processedImages);
  } else {
    console.warn(`⚠️ No processedImages for ${sku}; product will end with 0 images after delete.`);
  }

  // 2) Update core fields + set ACTIVE
  const productUpdateInput = {
    id: product.id,
    title: payload.title || product.title,
    vendor: payload.vendor || product.vendor || '',
    tags: payload.tags || product.tags || [],
    descriptionHtml: payload.bodyHtml || '',
    status: 'ACTIVE'
  };

  const up = await client.request(M_PRODUCT_UPDATE, { input: productUpdateInput });
  const upErrs = up.productUpdate?.userErrors || [];
  if (upErrs.length) console.warn('⚠️ productUpdate errors:', upErrs);
  else console.log('✅ Product updated & set to ACTIVE');

  // 3) Update price on existing (single) variant
  const variantId = product.variants?.edges?.[0]?.node?.id;
  if (variantId) {
    const priceStr = Number(payload?.variant?.price || 0).toFixed(2);
    const vup = await client.request(M_VARIANTS_BULK_UPDATE, {
      productId: product.id,
      variants: [{
        id: variantId,
        price: priceStr,
        inventoryItem: { sku }
      }]
    });
    const vErrs = vup.productVariantsBulkUpdate?.userErrors || [];
    if (vErrs.length) console.warn('⚠️ price update errors:', vErrs);
    else console.log(`✅ Price updated → $${priceStr}`);
  } else {
    console.warn(`⚠️ No variant found on product for ${sku}. Skipping price update.`);
  }

  // 4) Publish to all channels (always requested from publisher script)
  if (payload.publish === true) {
    await publishToAllChannels(product.id);
  }

  return { applied: true, reason: 'UPDATED_DRAFT_TO_ACTIVE', productId: product.id };
}

module.exports = { syncPuToShopify };
