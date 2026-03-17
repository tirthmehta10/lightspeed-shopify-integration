// src/services/xml/pu-xml-parser.js
'use strict';

const fs = require('fs');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');

function clean(s) {
  return (s ?? '').toString().trim();
}

const BULLET_FIELD_REGEX = /^bullet0*?(\d+)$/i;

function collectBullets(p) {
  // bullet1..bulletN (no hard cap)
  const keys = Object.keys(p || {}).filter(k => BULLET_FIELD_REGEX.test(k));
  keys.sort((a, b) => {
    const ia = parseInt(a.match(BULLET_FIELD_REGEX)[1], 10);
    const ib = parseInt(b.match(BULLET_FIELD_REGEX)[1], 10);
    return ia - ib;
  });

  const out = [];
  for (const k of keys) {
    const v = clean(p[k]);
    if (v) out.push(v);
  }

  // optional nested structure <bullets><bullet>...</bullet>...</bullets>
  const nested = p?.bullets || p?.Bullets || p?.BULLETS;
  if (nested) {
    const arr = Array.isArray(nested)
      ? nested
      : Array.isArray(nested.bullet)
        ? nested.bullet
        : nested.bullet ? [nested.bullet] : [];
    for (const v of arr) {
      const s = clean(v);
      if (s) out.push(s);
    }
  }

  return out;
}

function pickParts(doc) {
  if (!doc || typeof doc !== 'object') return [];
  // accept many common wrappers
  if (Array.isArray(doc.part)) return doc.part;
  if (doc.root?.part) return Array.isArray(doc.root.part) ? doc.root.part : [doc.root.part];
  if (doc.parts?.part) return Array.isArray(doc.parts.part) ? doc.parts.part : [doc.parts.part];
  if (doc.catalog?.part) return Array.isArray(doc.catalog.part) ? doc.catalog.part : [doc.catalog.part];
  // sometimes <root> directly contains array (no .part key if parser simplified)
  if (Array.isArray(doc.root)) return doc.root.flatMap(x => x?.part ? (Array.isArray(x.part) ? x.part : [x.part]) : []);
  return [];
}

function loadXmlParts(xmlPath) {
  const xml = fs.readFileSync(path.resolve(xmlPath), 'utf8');
  const parser = new XMLParser({ ignoreAttributes: false, trimValues: true });
  const doc = parser.parse(xml);

  const rawParts = pickParts(doc);
  return rawParts.map(p => ({
    // keys
    partNumber: clean(p.partNumber),
    punctuatedPartNumber: clean(p.punctuatedPartNumber),
    supplierNumber: clean(p.supplierNumber),

    // identity
    productId: clean(p.productId),
    productName: clean(p.productName),
    brandName: clean(p.brandName),

    // text + pricing
    partDescription: clean(p.partDescription),
    baseRetailPrice: clean(p.baseRetailPrice),
    originalRetailPrice: clean(p.originalRetailPrice),

    // status + media
    partStatusDescription: clean(p.partStatusDescription),
    productImage: clean(p.productImage),
    partImage: clean(p.partImage),

    // bullets (unlimited)
    bullets: collectBullets(p),

    _raw: p
  }));
}

/**
 * Build a Map where each sku-like key maps to an array of matching parts.
 * Default prioritizes punctuatedPartNumber.
 */
function indexBySkuFields(parts, fields = ['punctuatedPartNumber','partNumber','supplierNumber']) {
  const map = new Map();
  for (const p of parts) {
    for (const f of fields) {
      const key = p[f];
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(p);
    }
  }
  return map;
}

module.exports = { loadXmlParts, indexBySkuFields };
