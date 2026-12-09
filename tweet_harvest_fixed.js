/**
 * Fixed local replacement for tweet-harvest@2.6.1:
 *  - Sets auth_token cookie on `.x.com`
 *  - Navigates directly to `https://x.com/search?q=...&src=typed_query&f=live` (skips broken `/search-advanced` modal)
 *  - Intercepts `SearchTimeline` GraphQL JSON directly and extracts tweets + user bio/followers
 *  - Stops cleanly if X redirects to login or shows an anti-bot/CAPTCHA challenge.
 *
 * Usage:
 *   node tweet_harvest_fixed.js "<query>" "<out.csv>" <limit> <auth_token>
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth");
const Papa = require("papaparse");

chromium.use(stealth());

const [,, QUERY, OUT_CSV, LIMIT_STR = "300", AUTH_TOKEN, CT0 = ""] = process.argv;
if (!QUERY || !OUT_CSV || !AUTH_TOKEN) {
  console.error("Usage: node tweet_harvest_fixed.js <query> <out.csv> <limit> <auth_token> [ct0]");
  process.exit(1);
}
const LIMIT = parseInt(LIMIT_STR, 10) || 300;

function extractTweetsFromGraphQL(json) {
  const out = [];
  const instructions = json?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions || [];
  for (const ins of instructions) {
    const entries = ins.entries || (ins.entry ? [ins.entry] : []);
    for (const entry of entries) {
      let res = entry?.content?.itemContent?.tweet_results?.result;
      if (!res) continue;
      if (res.__typename === "TweetWithVisibilityResults" && res.tweet) res = res.tweet;
      const legacy = res?.legacy;
      const ures = res?.core?.user_results?.result;
      const uleg = ures?.legacy || {};
      const ucore = ures?.core || {};
      if (!legacy || !legacy.id_str) continue;
      const username = ucore.screen_name || uleg.screen_name || "";
      const entities = legacy?.entities || {};
      const media = legacy?.extended_entities?.media || entities?.media || [];
      const place = legacy?.place || {};
      out.push({
        id: legacy.id_str,
        tweet_url: username ? `https://x.com/${username}/status/${legacy.id_str}` : "",
        created_at: legacy.created_at || "",
        lang: legacy.lang || "",
        full_text: res?.note_tweet?.note_tweet_results?.result?.text || legacy.full_text || "",
        // Engagement
        reply_count: legacy.reply_count ?? 0,
        retweet_count: legacy.retweet_count ?? 0,
        favorite_count: legacy.favorite_count ?? 0,
        quote_count: legacy.quote_count ?? 0,
        bookmark_count: legacy.bookmark_count ?? 0,
        view_count: res?.views?.count ?? "",
        // Thread / Conversation
        conversation_id: legacy.conversation_id_str || "",
        in_reply_to_status_id: legacy.in_reply_to_status_id_str || "",
        in_reply_to_user_id: legacy.in_reply_to_user_id_str || "",
        in_reply_to_screen_name: legacy.in_reply_to_screen_name || "",
        quoted_status_id: legacy.quoted_status_id_str || "",
        is_quote_status: Boolean(legacy.is_quote_status),
        is_retweet: Boolean(legacy.retweeted_status_result),
        // Entities & Media
        hashtags: (entities.hashtags || []).map((h) => h.text).join("|"),
        mentions: (entities.user_mentions || []).map((m) => m.screen_name).join("|"),
        urls: (entities.urls || []).map((u) => u.expanded_url || u.url).join("|"),
        media_types: media.map((m) => m.type).join("|"),
        media_urls: media.map((m) => m.media_url_https).filter(Boolean).join("|"),
        // Geotag / Place
        place_id: place.id || "",
        place_name: place.name || "",
        place_full_name: place.full_name || "",
        place_type: place.place_type || "",
        place_country: place.country_code || "",
        place_bounding_box: place?.bounding_box?.coordinates ? JSON.stringify(place.bounding_box.coordinates) : "",
        geo_coordinates: legacy?.coordinates?.coordinates ? JSON.stringify(legacy.coordinates.coordinates) : "",
        // Author / Account metadata
        user_id: ures?.rest_id || legacy.user_id_str || "",
        username,
        user_name: ucore.name || uleg.name || "",
        user_description: uleg.description || "",
        user_location: uleg.location || "",
        user_created_at: ucore.created_at || uleg.created_at || "",
        user_followers_count: uleg.followers_count ?? "",
        user_following_count: uleg.friends_count ?? "",
        user_statuses_count: uleg.statuses_count ?? "",
        user_listed_count: uleg.listed_count ?? "",
        user_favourites_count: uleg.favourites_count ?? "",
        user_media_count: uleg.media_count ?? "",
        user_verified: Boolean(ures?.is_blue_verified || uleg.verified),
        user_verified_type: uleg.verified_type || (ures?.is_blue_verified ? "Blue" : ""),
        user_default_profile: uleg.default_profile ?? "",
        user_profile_image_url: ures?.avatar?.image_url || uleg.profile_image_url_https || "",
      });
    }
  }
  return out;
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  const cookies = [
    {
      name: "auth_token",
      value: AUTH_TOKEN,
      domain: ".x.com",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "None",
    },
  ];
  if (CT0) {
    cookies.push({
      name: "ct0",
      value: CT0,
      domain: ".x.com",
      path: "/",
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
    });
  }
  await context.addCookies(cookies);

  const page = await context.newPage();
  const seen = new Map();
  let lastBatchTime = Date.now();
  let searchResponses = 0;
  const MIN_DATE = new Date("2018-01-01T00:00:00Z");
  let oldestDate = null;
  let reachedCutoff = false;

  page.on("response", async (resp) => {
    const url = resp.url();
    if (!url.includes("SearchTimeline")) return;
    searchResponses++;
    const status = resp.status();
    if (status === 429) {
      console.log(`  [429] Rate limited on SearchTimeline (resp #${searchResponses})`);
      return;
    }
    if (status !== 200) {
      console.log(`  [HTTP ${status}] on SearchTimeline`);
      return;
    }
    try {
      const js = await resp.json();
      const batch = extractTweetsFromGraphQL(js);
      let added = 0;
      for (const tw of batch) {
        if (tw.created_at) {
          const dt = new Date(tw.created_at);
          if (!isNaN(dt.getTime())) {
            if (!oldestDate || dt < oldestDate) oldestDate = dt;
            if (dt < MIN_DATE) reachedCutoff = true;
          }
        }
        if (!seen.has(tw.id)) {
          seen.set(tw.id, tw);
          added++;
        }
      }
      const oldStr = oldestDate ? oldestDate.toISOString().slice(0, 10) : "?";
      if (added > 0) {
        lastBatchTime = Date.now();
        console.log(`  [SearchTimeline #${searchResponses}] +${added} tweets (total=${seen.size}, oldest=${oldStr})`);
      } else {
        console.log(`  [SearchTimeline #${searchResponses}] +0 new tweets (batch=${batch.length}, total=${seen.size}, oldest=${oldStr})`);
      }
    } catch (e) {
      console.log(`  [parse err] ${e.message}`);
    }
  });

  const searchUrl = `https://x.com/search?q=${encodeURIComponent(QUERY)}&src=typed_query&f=live`;
  console.log(`Navigating to: ${searchUrl}`);
  await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(5000);

  const curUrl = page.url();
  const title = await page.title();
  console.log(`Landed URL: ${curUrl} | Title: ${title}`);

  if (curUrl.includes("/login") || curUrl.includes("/i/flow/login") || curUrl.includes("mode=login")) {
    console.error("BLOCKED: Redirected to login — auth_token/ct0 is invalid or expired.");
    await browser.close();
    process.exit(2);
  }
  if (curUrl.includes("/account/access") || /captcha|arkose|challenge|verify/i.test(title)) {
    console.error("BLOCKED: X presented an anti-bot/verification challenge. Stopping.");
    await browser.close();
    process.exit(3);
  }

  let staleScrolls = 0;
  let prevSize = seen.size;
  while (seen.size < LIMIT && staleScrolls < 8 && !reachedCutoff) {
    await page.evaluate(() => window.scrollBy(0, 2200));
    await page.waitForTimeout(2800);
    if (seen.size === prevSize) {
      staleScrolls++;
    } else {
      staleScrolls = 0;
      prevSize = seen.size;
    }
    if (Date.now() - lastBatchTime > 25000) break;
  }
  if (reachedCutoff) console.log("STOPPED: reached 2018-01-01 cutoff.");

  const rows = Array.from(seen.values());
  if (rows.length > 0) {
    fs.mkdirSync(path.dirname(path.resolve(OUT_CSV)), { recursive: true });
    fs.writeFileSync(OUT_CSV, Papa.unparse(rows, { quotes: true }), "utf8");
    console.log(`DONE: saved ${rows.length} tweets to ${OUT_CSV}`);
  } else {
    console.log("DONE: 0 tweets captured.");
  }
  await browser.close();
})();
