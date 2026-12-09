# tweet-harvest-fixed

Lightweight Playwright-based replacement for the broken `/search-advanced` flow in `tweet-harvest@2.6.1`, with resilient endless scrolling, automatic HTTP 429 cooldowns, and `until:YYYY-MM-DD` date-hopping.

## What This Fixes
- Sets `auth_token` (and optional `ct0`) cookies directly on `.x.com`.
- Navigates straight to `https://x.com/search?q=...&src=typed_query&f=live` (skipping the broken `/search-advanced` modal).
- Intercepts `SearchTimeline` GraphQL responses directly to extract **46 metadata columns**, including 2026 X GraphQL fallbacks (`profile_bio`, `location`, `relationship_counts`, `verification`) so bio, location, and follower/following counts stay populated.
- **Endless scroll & rate-limit resilience** (in both `tweet_harvest_fixed.js` and `tweet_harvest_batch.js`):
  - **Progressive HTTP 429 cooldowns** (`90s → 180s → 300s → 600s`) that save progress to CSV, wait until X allows requests again, click Retry if shown, and never count toward stale/idle timeouts.
  - **Extended stale tolerance** (`40` stale scrolls with scroll-nudges + Retry clicks, `4 min` non-429 idle timeout).
  - **Automatic `until:YYYY-MM-DD` date-hopping** past X's ~1,000-tweet per-cursor wall (up to 100 hops) until the oldest tweet reaches your `min_date_iso` cutoff or X genuinely returns no older tweets.
  - **Resume support:** Re-running on an existing output CSV reloads seen tweet IDs and resumes from the oldest collected date.
- Stops cleanly if X redirects to login or shows an anti-bot/CAPTCHA challenge (saving collected tweets first).

## Extracted Metadata (46 Columns per Tweet)
All fields are parsed directly from X's `SearchTimeline` GraphQL payload with zero extra requests:
- **Core:** `id`, `tweet_url`, `created_at`, `lang`, `full_text` (incl. long `note_tweet`)
- **Engagement:** `reply_count`, `retweet_count`, `favorite_count`, `quote_count`, `bookmark_count`, `view_count`
- **Threads:** `conversation_id`, `in_reply_to_status_id`, `in_reply_to_user_id`, `in_reply_to_screen_name`, `quoted_status_id`, `is_quote_status`, `is_retweet`
- **Entities & Media:** `hashtags`, `mentions`, `urls`, `media_types`, `media_urls`
- **Geotag / Place:** `place_id`, `place_name`, `place_full_name`, `place_type`, `place_country`, `place_bounding_box`, `geo_coordinates`
- **Author Profile:** `user_id`, `username`, `user_name`, `user_description` (bio), `user_location`, `user_created_at`, `user_followers_count`, `user_following_count`, `user_statuses_count`, `user_listed_count`, `user_favourites_count`, `user_media_count`, `user_verified`, `user_verified_type`, `user_default_profile`, `user_profile_image_url`

## Setup
```bash
npm install
npx playwright install chromium
```

## Usage

### Single query (supports endless scroll)
Pass `0` or `all` as `<limit>` to run endless scroll back to `[min_date_iso]` (defaults to `2018-01-01T00:00:00Z`), or pass a positive integer to cap the count:
```bash
node tweet_harvest_fixed.js "<query>" "<out.csv>" all <auth_token> [ct0] [min_date_iso]
```
Example (endless scroll back to 2025-01-01):
```bash
node tweet_harvest_fixed.js '"koperasi desa" lang:id' out_kopdes.csv all <auth_token> <ct0> 2025-01-01T00:00:00Z
```

### Batch crawl (checkpointed + endless scroll)
Create a `keywords.json` file (`[["slug", "search query"], ...]` — see `keywords.example.json`), then run:
```bash
node tweet_harvest_batch.js <auth_token> <ct0> keywords.json 2025-01-01T00:00:00Z
```

## Notes
- Inspired by Helmi Satria's `tweet-harvest`.
- Never commit your `auth_token`, `ct0`, or scraped CSVs (ignored in `.gitignore`).
- For academic/research use; respect X Terms of Service and user privacy.
