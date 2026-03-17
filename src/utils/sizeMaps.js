const TEXT_ORDER = ["XS","S","M","L","XL","2XL","3XL","4XL","5XL","YXS","YS","YM","YL","YXL"];

function normalizeSize(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toUpperCase();
  s = s.replace(/X-LARGE/g, "XL").replace(/\s+/g, "");
  if (["SMALL","SML"].includes(s)) s = "S";
  if (["MEDIUM","MED"].includes(s)) s = "M";
  if (["LARGE"].includes(s)) s = "L";
  if (["XXL","2X"].includes(s)) s = "2XL";
  if (["XXXL","3X"].includes(s)) s = "3XL";
  if (["XXXXL","4X"].includes(s)) s = "4XL";
  const num = s.match(/^(\d{2,3})$/);
  return num ? num[1] : s;
}

function rankSize(size) {
  if (!size) return Number.MAX_SAFE_INTEGER;
  if (/^\d{2,3}$/.test(size)) return parseInt(size, 10);
  const i = TEXT_ORDER.indexOf(size);
  return i >= 0 ? i : 999;
}

module.exports = { normalizeSize, rankSize, TEXT_ORDER };
