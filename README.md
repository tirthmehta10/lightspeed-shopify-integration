# Lightspeed DMS × Shopify Integration

A professional-grade automation system that synchronizes inventory, pricing, and product data between **Lightspeed DMS** and a **Shopify** ecommerce store — with full dropshipping support for WPS and Parts Unlimited, and AI-powered product descriptions via Claude.

---

## Features

- **Live Inventory & Price Sync** — pulls stock and pricing from Lightspeed every 2 hours and pushes to Shopify
- **Three Supplier Integrations** — WPS (Western Power Sports), PU (Parts Unlimited), and BRP (Ski-Doo, Sea-Doo, Can-Am)
- **Automated Dropshipping** — automatically forwards Shopify orders to WPS or PU and pushes tracking back
- **Redis Cache Layer** — high-speed caching to minimize Shopify API calls
- **AI Product Descriptions** — Claude AI generates SEO-optimized & AIO-optimized descriptions for all supplier products (BRP, WPS, and Parts Unlimited)
- **Catalog Publishing** — publishes products from CSV and XML supplier files to Shopify
- **Maintenance Utilities** — deduplication, title formatting, inventory checks

---

## Project Structure

```
src/
├── jobs/
│   ├── catalog/          # Publish products from supplier files to Shopify
│   ├── fulfillment/      # Dropship order fulfillment (WPS, PU)
│   ├── inventory/        # Inventory & price sync jobs
│   └── maintenance/      # Cleanup and quality control jobs
├── services/
│   ├── ai/               # Claude AI description generation
│   ├── lightspeed/       # Lightspeed DMS API
│   ├── shopify/          # Shopify GraphQL API
│   ├── wps/              # Western Power Sports API
│   └── pu/               # Parts Unlimited API
├── parsers/              # XML/CSV data parsers
└── utils/                # Shared utilities
debug/                    # Diagnostic one-off scripts
data/                     # Supplier CSV and XML catalog files
```

---

## Available Scripts

### Fulfillment
| Command | Description |
|---|---|
| `npm run fulfill:wps` | Process and fulfill WPS dropship orders |
| `npm run fulfill:pu` | Process and fulfill Parts Unlimited dropship orders |

### Catalog
| Command | Description |
|---|---|
| `npm run catalog:brp` | Sync BRP CSV catalog (Ski-Doo, Sea-Doo, Can-Am) to Shopify |
| `npm run catalog:pu` | Sync Parts Unlimited XML catalog to Shopify |
| `npm run catalog:wps` | Sync WPS SKUs to Shopify |
| `npm run catalog:drafts` | Sync draft products to Shopify |

### Inventory
| Command | Description |
|---|---|
| `npm run inventory:cache` | Sync prices & inventory via Redis cache (recommended — run every 2 hrs) |
| `npm run inventory:sync` | Direct price & inventory sync to Shopify |
| `npm run inventory:drafts` | Sync draft product inventory via Redis cache |
| `npm run inventory:check` | Check inventory sync accuracy |

### Maintenance
| Command | Description |
|---|---|
| `npm run maintenance:dedupe` | Remove duplicate DRAFT SKUs from Shopify |
| `npm run maintenance:po` | Check active PO SKUs |
| `npm run maintenance:titles` | Uppercase all active product titles |
| `npm run maintenance:merge` | Merge Fly Racing size variants |

---

## Setup

### Prerequisites
- Node.js 18+
- Redis (running on `localhost:6379`)
- Lightspeed API credentials
- Shopify Admin API credentials
- WPS API credentials
- Parts Unlimited API credentials
- Anthropic API key (for AI descriptions)

### Installation

```bash
git clone https://github.com/tirthmehta10/lightspeed-shopify-integration.git
cd lightspeed-shopify-integration
npm install
```

### Environment Variables

Create a `.env` file in the root directory:

```env
SHOPIFY_STORE_URL=your-store.myshopify.com
SHOPIFY_ACCESS_TOKEN=your_shopify_token

LIGHTSPEED_API_KEY=your_lightspeed_key
LIGHTSPEED_ACCOUNT_ID=your_account_id

WPS_API_KEY=your_wps_key
WPS_API_URL=https://api.wps-inc.com

PU_API_KEY=your_pu_key
PU_API_URL=https://api.partsunlimited.com

ANTHROPIC_API_KEY=your_claude_key
```

### Run Daily Sync (Every 2 Hours)

**Windows Task Scheduler:**
```
Action: cmd.exe
Arguments: /c "cd /d C:\your-project && npm run inventory:cache"
Trigger: Daily, repeat every 2 hours
```

---

## Suppliers

| Supplier | Type | SKU Code |
|---|---|---|
| WPS (Western Power Sports) | Dropship | `WP` |
| Parts Unlimited (Lemans) | Dropship | `PU` |
| BRP (Ski-Doo, Sea-Doo, Can-Am) | Catalog | 'BRP' |

---

## Tech Stack

- **Node.js** — runtime
- **Shopify GraphQL API** — product, inventory, and order management
- **Lightspeed REST API** — in-store inventory and pricing
- **Redis** — high-speed caching layer
- **Claude AI (Anthropic)** — AI-generated SEO product descriptions
- **fast-xml-parser** — PU XML catalog parsing
- **sharp / adm-zip / axios** — image processing pipeline
