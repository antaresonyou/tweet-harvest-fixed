/**
 * Resilient batch X web-search harvester v2 (auth_token + ct0, 2018-01-01 cutoff).
 *
 * Harder to time out:
 *  - Up to 18 stale scrolls with scroll-up/down nudges + clicking X's "Retry" button if shown
 *  - 90s idle timeout & automatic 65s cooldown on HTTP 429 rate limits
 *  - Stops cleanly only when oldest tweet < 2018-01-01, true empty bottom, or 18 stale nudges
 *  - Per-keyword CSV saved under tweets-data/th_v2_<slug>.csv + th_v2_checkpoint.json
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth");
const Papa = require("papaparse");

chromium.use(stealth());

const [,, AUTH_TOKEN, CT0 = "", KW_FILE = "keywords.example.json", MIN_DATE_STR = "2018-01-01T00:00:00Z"] = process.argv;
if (!AUTH_TOKEN || !CT0) {
  console.error("Usage: node tweet_harvest_batch.js <auth_token> <ct0> [keywords.json] [min_date_iso]");
  process.exit(1);
}

const MIN_DATE = new Date(MIN_DATE_STR);
const CKPT_FILE = "th_v2_checkpoint.json";
const OUT_DIR = "tweets-data";
fs.mkdirSync(OUT_DIR, { recursive: true });

const KEYWORDS = JSON.parse(fs.readFileSync(KW_FILE, "utf8"));

function loadCkpt() {
  if (fs.existsSync(CKPT_FILE)) return JSON.parse(fs.readFileSync(CKPT_FILE, "utf8"));
  return {};
}
function saveCkpt(ck) {
  fs.writeFileSync(CKPT_FILE, JSON.stringify(ck, null, 2), "utf8");
}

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

async function crawlOne(context, slug, query) {
  const page = await context.newPage();
  const seen = new Map();
  let lastBatchTime = Date.now();
  let searchResponses = 0;
  let emptyBatches = 0;
  let rateLimitedAt = 0;
  let oldestDate = null;
  let reachedCutoff = false;

  page.on("response", async (resp) => {
    const url = resp.url();
    if (!url.includes("SearchTimeline")) return;
    searchResponses++;
    const status = resp.status();
    if (status === 429) {
      rateLimitedAt = Date.now();
      console.log(`  [${slug}] [429] Rate limited — will cool down 65s`);
      return;
    }
    if (status !== 200) {
      console.log(`  [${slug}] [HTTP ${status}]`);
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
          tw.th_keyword = slug;
          seen.set(tw.id, tw);
          added++;
        }
      }
      if (added > 0) {
        lastBatchTime = Date.now();
        emptyBatches = 0;
      } else if (batch.length === 0) {
        emptyBatches++;
      }
    } catch (_) {}
  });

  const searchUrl = `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query&f=live`;
  await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(5500);

  const curUrl = page.url();
  if (curUrl.includes("/login") || curUrl.includes("/i/flow/login") || curUrl.includes("mode=login")) {
    await page.close();
    throw new Error("AUTH_EXPIRED");
  }

  let staleScrolls = 0;
  let prevSize = seen.size;
  while (staleScrolls < 18 && !reachedCutoff && emptyBatches < 3) {
    if (rateLimitedAt && Date.now() - rateLimitedAt < 65000) {
      await page.waitForTimeout(65000);
      rateLimitedAt = 0;
      lastBatchTime = Date.now();
    }
    await page.evaluate(() => window.scrollBy(0, 2600));
    await page.waitForTimeout(3000);

    if (seen.size === prevSize) {
      staleScrolls++;
      // Every 3 stale scrolls, nudge up/down and click any Retry button
      if (staleScrolls % 3 === 0) {
        await page.evaluate(() => window.scrollBy(0, -1200));
        await page.waitForTimeout(1500);
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        try {
          const retryBtn = page.locator('button:has-text("Retry"), span:has-text("Retry")').first();
          if (await retryBtn.isVisible({ timeout: 500 })) await retryBtn.click();
        } catch (_) {}
        await page.waitForTimeout(2500);
      }
    } else {
      staleScrolls = 0;
      prevSize = seen.size;
      if (seen.size % 100 < 20) {
        const oldStr = oldestDate ? oldestDate.toISOString().slice(0, 10) : "?";
        console.log(`  [${slug}] progress: ${seen.size} tweets (oldest=${oldStr})`);
      }
    }

    if (Date.now() - lastBatchTime > 90000) break;
  }

  const rows = Array.from(seen.values());
  const outCsv = path.join(OUT_DIR, `th_v2_${slug}.csv`);
  if (rows.length > 0) {
    fs.writeFileSync(outCsv, Papa.unparse(rows, { quotes: true }), "utf8");
  }
  const oldStr = oldestDate ? oldestDate.toISOString().slice(0, 10) : null;
  const reason = reachedCutoff ? "cutoff_2018" : (emptyBatches >= 3 ? "empty_bottom" : "stale_exhausted");
  console.log(`[DONE] ${slug.padEnd(26)} | saved=${rows.length} | oldest=${oldStr} | stop=${reason}`);
  await page.close();
  return { done: true, saved: rows.length, oldest: oldStr, stop: reason, file: rows.length ? outCsv : null };
}

(async () => {
  const ckpt = loadCkpt();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  await context.addCookies([
    { name: "auth_token", value: AUTH_TOKEN, domain: ".x.com", path: "/", httpOnly: true, secure: true, sameSite: "None" },
    { name: "ct0", value: CT0, domain: ".x.com", path: "/", httpOnly: false, secure: true, sameSite: "Lax" },
  ]);

  for (const [slug, query] of KEYWORDS) {
    if (ckpt[slug]?.done) {
      console.log(`[SKIP] ${slug} already done (saved=${ckpt[slug].saved}, oldest=${ckpt[slug].oldest})`);
      continue;
    }
    console.log(`\n=== Crawling ${slug} (${query}) ===`);
    try {
      const res = await crawlOne(context, slug, query);
      ckpt[slug] = res;
      saveCkpt(ckpt);
    } catch (e) {
      console.error(`[ERR] ${slug}: ${e.message}`);
      if (e.message === "AUTH_EXPIRED") break;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }

  await browser.close();
  console.log("\n=== BATCH v2 COMPLETE ===");
})();
