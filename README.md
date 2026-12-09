# tweet-harvest-fixed

Lightweight Playwright-based replacement for the broken `/search-advanced` flow in `tweet-harvest@2.6.1`.

## What This Fixes
- Sets `auth_token` (and optional `ct0`) cookies directly on `.x.com`.
- Navigates straight to `https://x.com/search?q=...&src=typed_query&f=live` (skipping the broken `/search-advanced` modal).
- Intercepts `SearchTimeline` GraphQL responses directly to extract full tweet text (`note_tweet` supported), engagement counts, and user profile metadata (`username`, `user_description`, `user_location`, `user_followers_count`).
- Stops cleanly if X redirects to login or shows an anti-bot/CAPTCHA challenge.
- Includes `tweet_harvest_batch.js` for resilient multi-keyword crawling with checkpointing, retry nudges, and HTTP 429 cooldowns.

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
