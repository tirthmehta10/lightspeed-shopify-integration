// src/utils/sizeParsing.js
'use strict';

const ORDER = ['XS','S','M','L','XL','2XL','3XL','4XL','5XL'];
const ALIASES = {
  XXS: 'XS', SMALL: 'S', MEDIUM: 'M', LARGE: 'L',
  XXL: '2XL', '2X': '2XL', '3X': '3XL', '4X': '4XL', '5X': '5XL'
};

const trim = s => (s || '').toString().trim();

// return canonical size string or null
function detectSize(text) {
  const s = trim(text).toUpperCase();

  // 1) US/EU/UK footwear
  const mUS = s.match(/\bUS\s*(\d+(?:\.\d+)?)\b/);
  const mEU = s.match(/\bEU\s*(\d+)\b/);
  const mUK = s.match(/\bUK\s*(\d+(?:\.\d+)?)\b/);
  if (mUS) return `US ${mUS[1]}`;
  if (mEU) return `EU ${mEU[1]}`;
  if (mUK) return `UK ${mUK[1]}`;

  // 2) Waist/Inseam patterns: "W32 L34", "32x34", "32/34"
  const mWL = s.match(/\bW\s*(\d{2})\s*[\/xX]?\s*L\s*(\d{2})\b/);
  if (mWL) return `W${mWL[1]}/L${mWL[2]}`;
  const mSlash = s.match(/\b(\d{2})\s*[\/xX]\s*(\d{2})\b/);
  if (mSlash) return `${mSlash[1]}/${mSlash[2]}`;

  // 3) Alpha sizes (XS..5XL + aliases)
  for (const size of ORDER) if (new RegExp(`\\b${size}\\b`).test(s)) return size;
  for (const [k,v] of Object.entries(ALIASES)) if (new RegExp(`\\b${k}\\b`).test(s)) return v;

  // 4) Fallback: trailing 2-digit (e.g., "38")
  const m2 = s.match(/(\d{2})(?:\s*)$/);
  if (m2) return m2[1];

  return null;
}

// ranking for mixed sizes
function sizeSortRank(sz) {
  if (!sz) return 9999;

  // alpha
  const idx = ORDER.indexOf(sz);
  if (idx >= 0) return 100 + idx;

  // US/EU/UK numeric
  let m = sz.match(/^US\s*(\d+(?:\.\d+)?)$/);
  if (m) return 300 + parseFloat(m[1]);

  m = sz.match(/^EU\s*(\d+)$/);
  if (m) return 400 + parseInt(m[1], 10);

  m = sz.match(/^UK\s*(\d+(?:\.\d+)?)$/);
  if (m) return 500 + parseFloat(m[1]);

  // W/L or 32/34 — sort by first number
  m = sz.match(/^W?(\d{2})[\/]L?(\d{2})$/);
  if (m) return 600 + parseInt(m[1], 10);

  // plain 2-digit
  m = sz.match(/^(\d{2})$/);
  if (m) return 700 + parseInt(m[1], 10);

  return 9999;
}

function sortSizes(sizes) {
  return [...new Set(sizes)].sort((a,b) => sizeSortRank(a) - sizeSortRank(b));
}

function chooseParent(sizes) {
  const sorted = sortSizes(sizes);
  return sorted[0] || null;
}

module.exports = { detectSize, sortSizes, chooseParent, ORDER, ALIASES, sizeSortRank };
