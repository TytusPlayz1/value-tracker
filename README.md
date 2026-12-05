# PC Part Market Tracker

Cloudflare Worker + D1. Tracks PC part prices across stores, filters junk/outliers, and shows per-store and overall averages.

- `index.js` - website, API, and scheduled price checks
- `wrangler.toml` - D1 binding and cron triggers (deployed automatically)

## Secrets (set in Cloudflare dashboard, never in this repo)
`ADMIN_KEY`, `BESTBUY_KEY`, `EBAY_ID`, `EBAY_SECRET`, `SERPER_KEY`

## Load first prices
Open `/api/refresh?k=YOUR_ADMIN_KEY&src=bb`, then `src=eb`, then `src=sp`.
