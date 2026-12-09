# tweet-harvest-fixed

Lightweight Playwright-based replacement for the broken `/search-advanced` flow in `tweet-harvest@2.6.1`.

## What This Fixes
- Sets `auth_token` (and optional `ct0`) cookies directly on `.x.com`.
- Navigates straight to `https://x.com/search?q=...&src=typed_query&f=live` (skipping the broken `/search-advanced` modal).
- Intercepts `SearchTimeline` GraphQL responses directly to extract full tweet text (`note_tweet` supported), engagement counts, and user profile metadata (`username`, `user_description`, `user_location`, `user_followers_count`).
- Stops cleanly if X redirects to login or shows an anti-bot/CAPTCHA challenge.
- Includes `tweet_harvest_batch.js` for resilient multi-keyword crawling with checkpointing, retry nudges, and HTTP 429 cooldowns.

## Setup
```bash
npm install
npx playwright install chromium
```

## Usage

### Single query
```bash
node tweet_harvest_fixed.js "<query>" "<out.csv>" <limit> <auth_token> [ct0]
```

### Batch crawl (checkpointed)
Create a `keywords.json` file (`[["slug", "search query"], ...]` — see `keywords.example.json`), then run:
```bash
node tweet_harvest_batch.js <auth_token> <ct0> keywords.json 2024-01-01T00:00:00Z
```

## Notes
- Inspired by Helmi Satria's `tweet-harvest`.
- Never commit your `auth_token`, `ct0`, or scraped CSVs (ignored in `.gitignore`).
- For academic/research use; respect X Terms of Service and user privacy.
