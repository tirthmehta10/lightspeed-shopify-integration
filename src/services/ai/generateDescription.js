'use strict';

const Anthropic = require('@anthropic-ai/sdk');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

/**
 * Generates an SEO + AIO optimized Shopify product description
 * using the Feature + Benefit + Proof formula.
 *
 * @param {Object} product
 * @param {string} product.name
 * @param {string} product.brand
 * @param {string} product.sku
 * @param {string} product.productType
 * @param {string} product.price
 * @param {string} [product.description]
 * @param {string} [product.features]
 * @param {string} [product.fitsOn]
 * @returns {Promise<string|null>} HTML string or null on failure
 */
async function generateDescription(product) {
  const { name, brand, sku, productType, price, description, features, fitsOn } = product;

  const rawParts = [];
  if (description && description.trim()) rawParts.push(`Description:\n${description.trim()}`);
  if (features && features.trim()) rawParts.push(`Features:\n${features.trim()}`);
  if (fitsOn && fitsOn.trim()) rawParts.push(`Fits On:\n${fitsOn.trim()}`);

  const rawData = rawParts.length
    ? rawParts.join('\n\n')
    : 'No supplier data available. Use your knowledge of this product and brand to write the description.';

  const prompt = `You are an expert Shopify copywriter for a powersports dealership selling motorcycle parts, snowmobile gear, ATV accessories, riding apparel, helmets, boots, and OEM/aftermarket parts.

PRODUCT DATA:
Name: ${name}
Brand: ${brand}
SKU: ${sku}
Type: ${productType}
Price: $${price}

RAW SUPPLIER DATA:
${rawData}

TASK:
Write a Shopify product description optimized for Google Page 1 and Google AI Overview (AIO). Sound like it was written by a knowledgeable rider or gear expert, not by AI.

OUTPUT STRUCTURE — follow exactly:

OPENING — 3 to 4 short sentences:
- Sentence 1: Factual statement about what it is, who it is for, and the top benefit. Include the best long-tail keyword a buyer would search on Google for this exact product naturally in this sentence.
- Sentence 2: Key use case, compatibility, or application.
- Sentence 3: One sensory or power word naturally woven in (rugged, precise, smooth, crisp, aggressive, reliable, sharp).
- Sentence 4 (optional): Confidence or trust line.
- Sound natural and conversational like a gear expert talking to a fellow rider, not a product listing.

BULLET POINTS — 5 to 6 bullets max:
Each bullet must follow these rules:
- One natural flowing sentence with no dashes, no colons, no em dashes, no separators of any kind inside the bullet
- Weave Feature + Benefit + Proof into one smooth sentence
- Start each bullet with a strong verb or descriptive word (Keeps, Built, Designed, Protects, Seals, Locks, Fits, Delivers, etc.)
- Max 15 words per bullet — short, sharp, scannable
- Vary the sentence structure so not every bullet starts the same way
- No generic filler words like "high quality", "great product", or "durable"
- At least 1 bullet mentions fit or compatibility naturally
- At least 1 bullet uses a long-tail search keyword naturally

CLOSING — 1 sentence:
Brand name + product type + trust signal written naturally. Use one of: authorized dealer, guaranteed fitment, or easy returns. No dashes. Sound human.

HUMAN TONE RULES — strictly follow:
- Write like a knowledgeable rider recommending gear to a friend
- Use contractions where natural (it's, you'll, won't, don't)
- Vary sentence structure throughout the whole description
- Never use these words: "meticulously", "seamlessly", "elevate", "unlock", "innovative", "cutting-edge", "game-changer", "leverage", "utilize", "ensure", "robust", "comprehensive", "tailored", "crafted"
- Every sentence must sound like a real person wrote it

SEO RULES:
- Long-tail keyword in first sentence only
- Secondary keyword once in bullets naturally
- Max 2 uses of any one keyword across the whole description
- Grade 8 reading level — plain direct language
- Rewrite everything — do NOT copy raw supplier data word for word

AIO RULES (Google AI Overview):
- First sentence must directly answer: "What is this and who is it for?"
- Include at least 1 factual spec pairing (e.g. "fits 2020-2025 Ski-Doo Renegade 850 E-TEC")
- Use declarative factual sentences — no hype or fluff
- AI models extract structured facts not marketing language

RETURN: valid HTML only — no markdown, no explanations, nothing outside the HTML tags.

<p>[3 to 4 sentence opening]</p>
<ul>
  <li>[bullet]</li>
  <li>[bullet]</li>
  <li>[bullet]</li>
  <li>[bullet]</li>
  <li>[bullet]</li>
</ul>
<p>[closing line]</p>`;

  try {
    const message = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }]
    });

    const raw = message.content?.[0]?.text || '';

    // Strip markdown code fences if Claude wraps response in ```html ... ```
    const html = raw
      .trim()
      .replace(/^```html\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    if (!html || !html.includes('<p>') || !html.includes('<ul>')) {
      console.warn(`[generateDescription] Unexpected response format for SKU ${sku} — falling back`);
      return null;
    }

    return html;
  } catch (error) {
    console.warn(`[generateDescription] Claude API failed for SKU ${sku}: ${error.message} — falling back to raw description`);
    return null;
  }
}

module.exports = { generateDescription };
