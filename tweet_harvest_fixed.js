/**
 * Resilient single-query X web-search harvester v4
 * (Latest/f=live endless scroll + adaptive until_time hopping + progressive 429 cooldown).
 *
 * Key upgrades over tweet-harvest@2.6.1:
 *  - Sets auth_token (and optional ct0) cookies directly on `.x.com`
 *  - Navigates directly to `https://x.com/search?q=...&src=typed_query&f=live` (skips broken `/search-advanced` modal)
 *  - Intercepts `SearchTimeline` GraphQL JSON directly and extracts 46 metadata fields
 *    (including 2026 X GraphQL fallbacks for bio/location/followers) and skips promoted ads
 *  - Anti-thinning adaptive `until_time:<unix_sec>` hopping:
 *      * Caps each scroll session at HOP_TWEET_CAP (default 800) new tweets—well before X's
 *        ~1,800–2,000-tweet f=live cursor thinning zone—then opens a fresh search page at
 *        `until_time:<oldestEpoch + 60>` (second-level precision, handles 1,000+ tweets/hour)
 *      * Falls back to `max_id:<oldestId - 1>` if >800 tweets occur inside the same 60 seconds
 *      * Unlimited hops until `min_date_iso`, `<limit>`, or true search exhaustion
 *  - Progressive HTTP 429 cooldowns (90s -> 180s -> 300s -> 600s) that save CSV progress,
 *    click Retry, and never count toward stale/idle timeouts
 *  - Resumes cleanly from existing output CSV and saves incrementally on cooldowns and hops
 *  - Stops cleanly if X redirects to login or shows an anti-bot/CAPTCHA challenge.
 *
 * Usage:
 *   node tweet_harvest_fixed.js "<query>" "<out.csv>" <limit|0|all> <auth_token> [ct0] [min_date_iso]
 *
 * Optional env vars:
 *   HOP_TWEET_CAP=800   (tweets per scroll page before opening a fresh until_time hop)
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth");
const Papa = require("papaparse");

chromium.use(stealth());

const [
  ,
  ,
  QUERY,
  OUT_CSV,
  LIMIT_STR = "0",
  AUTH_TOKEN,
  CT0 = "",
  MIN_DATE_STR = "2018-01-01T00:00:00Z",
] = process.argv;

if (!QUERY || !OUT_CSV || !AUTH_TOKEN) {
  console.error(
    "Usage: node tweet_harvest_fixed.js <query> <out.csv> <limit|0|all> <auth_token> [ct0] [min_date_iso]"
  );
  process.exit(1);
}

const isEndless =
  LIMIT_STR === "0" || /^(all|inf|infinity|endless)$/i.test(LIMIT_STR);
const LIMIT = isEndless ? Infinity : parseInt(LIMIT_STR, 10) || Infinity;
const MIN_DATE = new Date(MIN_DATE_STR);
const HOP_TWEET_CAP = Math.max(100, parseInt(process.env.HOP_TWEET_CAP || "800", 10) || 800);
const OVERLAP_SEC = 60;
const MAX_STALE = 40;
const IDLE_TIMEOUT_MS = 240000; // 4 min non-429 idle timeout
const COOLDOWN_STEPS_SEC = [90, 180, 300, 600];

function extractTweetsFromGraphQL(json) {
  const out = [];
  const instructions =
    json?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions ||
    [];
  for (const ins of instructions) {
    const entries = ins.entries || (ins.entry ? [ins.entry] : []);
    for (const entry of entries) {
      if (entry?.entryId && String(entry.entryId).startsWith("promoted-")) continue;
      let res = entry?.content?.itemContent?.tweet_results?.result;
      if (!res) continue;
      if (res.__typename === "TweetWithVisibilityResults" && res.tweet)
        res = res.tweet;
      const legacy = res?.legacy;
      const ures = res?.core?.user_results?.result || {};
      const uleg = ures.legacy || {};
      const ucore = ures.core || {};
      const urel = ures.relationship_counts || {};
      const ubio = ures.profile_bio || {};
      const uloc = ures.location || {};
      if (!legacy || !legacy.id_str) continue;
      const username = ucore.screen_name || uleg.screen_name || "";
      const entities = legacy?.entities || {};
      const media = legacy?.extended_entities?.media || entities?.media || [];
      const place = legacy?.place || {};
      out.push({
        id: legacy.id_str,
        tweet_url: username
          ? `https://x.com/${username}/status/${legacy.id_str}`
          : "",
        created_at: legacy.created_at || "",
        lang: legacy.lang || "",
        full_text:
          res?.note_tweet?.note_tweet_results?.result?.text ||
          legacy.full_text ||
          "",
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
        mentions: (entities.user_mentions || [])
          .map((m) => m.screen_name)
          .join("|"),
        urls: (entities.urls || [])
          .map((u) => u.expanded_url || u.url)
          .join("|"),
        media_types: media.map((m) => m.type).join("|"),
        media_urls: media
          .map((m) => m.media_url_https)
          .filter(Boolean)
          .join("|"),
        // Geotag / Place
        place_id: place.id || "",
        place_name: place.name || "",
        place_full_name: place.full_name || "",
        place_type: place.place_type || "",
        place_country: place.country_code || "",
        place_bounding_box: place?.bounding_box?.coordinates
          ? JSON.stringify(place.bounding_box.coordinates)
          : "",
        geo_coordinates: legacy?.coordinates?.coordinates
          ? JSON.stringify(legacy.coordinates.coordinates)
          : "",
        // Author / Account metadata (legacy + 2026 schema fallbacks)
        user_id: ures.rest_id || legacy.user_id_str || "",
        username,
        user_name: ucore.name || uleg.name || "",
        user_description: uleg.description ?? ubio.description ?? "",
        user_location: uleg.location ?? uloc.location ?? "",
        user_created_at: ucore.created_at || uleg.created_at || "",
        user_followers_count: uleg.followers_count ?? urel.followers ?? "",
        user_following_count: uleg.friends_count ?? urel.following ?? "",
        user_statuses_count: uleg.statuses_count ?? "",
        user_listed_count: uleg.listed_count ?? "",
        user_favourites_count: uleg.favourites_count ?? "",
        user_media_count: uleg.media_count ?? "",
        user_verified: Boolean(
          ures.is_blue_verified || uleg.verified || ures.verification?.verified
        ),
        user_verified_type:
          uleg.verified_type ||
          ures.verification?.verified_type ||
          (ures.is_blue_verified ? "Blue" : ""),
        user_default_profile: uleg.default_profile ?? "",
        user_profile_image_url:
          ures?.avatar?.image_url || uleg.profile_image_url_https || "",
      });
    }
  }
  return out;
}

function loadExistingCsv(outCsv) {
  const seen = new Map();
  let oldestDate = null;
  let oldestId = null;
  if (!fs.existsSync(outCsv)) return { seen, oldestDate, oldestId };
  const parsed = Papa.parse(fs.readFileSync(outCsv, "utf8"), {
    header: true,
    skipEmptyLines: true,
  });
  for (const row of parsed.data) {
    if (!row.id) continue;
    seen.set(row.id, row);
    if (row.created_at) {
      const dt = new Date(row.created_at);
      if (!isNaN(dt.getTime()) && (!oldestDate || dt < oldestDate)) {
        oldestDate = dt;
        oldestId = row.id;
      }
    }
  }
  return { seen, oldestDate, oldestId };
}

function saveCsv(outCsv, seen) {
  const rows = Array.from(seen.values());
  if (rows.length > 0) {
    fs.mkdirSync(path.dirname(path.resolve(outCsv)), { recursive: true });
    fs.writeFileSync(outCsv, Papa.unparse(rows, { quotes: true }), "utf8");
  }
  return rows.length;
}

function buildHopQuery(baseQuery, hop, oldestDate, oldestId, prevUntilEpoch) {
  if (hop === 1 && !oldestDate) return { curQuery: baseQuery, untilEpoch: null };
  const cleaned = baseQuery
    .replace(/\s+(?:until|until_time|max_id):\S+/gi, "")
    .trim();
  if (!oldestDate) return { curQuery: cleaned, untilEpoch: null };

  const oldestEpoch = Math.floor(oldestDate.getTime() / 1000);
  const candidateUntil = oldestEpoch + OVERLAP_SEC;

  // Mega-viral burst (>HOP_TWEET_CAP tweets inside OVERLAP_SEC): step by exact tweet ID
  if (prevUntilEpoch !== null && candidateUntil >= prevUntilEpoch && oldestId) {
    try {
      const prevId = (BigInt(oldestId) - 1n).toString();
      return { curQuery: `${cleaned} max_id:${prevId}`, untilEpoch: oldestEpoch };
    } catch (_) {
      const tightUntil = Math.max(0, oldestEpoch - 1);
      return { curQuery: `${cleaned} until_time:${tightUntil}`, untilEpoch: tightUntil };
    }
  }

  return {
    curQuery: `${cleaned} until_time:${candidateUntil}`,
    untilEpoch: candidateUntil,
  };
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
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

  const { seen, oldestDate: initOldest, oldestId: initOldestId } = loadExistingCsv(OUT_CSV);
  let oldestDate = initOldest;
  let oldestId = initOldestId;
  let reachedCutoff = Boolean(oldestDate && oldestDate < MIN_DATE);

  if (seen.size > 0) {
    console.log(
      `Resuming from ${seen.size} existing tweets in ${OUT_CSV} (oldest=${
        oldestDate ? oldestDate.toISOString() : "?"
      })`
    );
  }

  let hop = 0;
  let prevUntilEpoch = null;
  let zeroHopStreak = 0;

  while (seen.size < LIMIT && !reachedCutoff) {
    hop++;
    const { curQuery, untilEpoch } = buildHopQuery(
      QUERY,
      hop,
      oldestDate,
      oldestId,
      prevUntilEpoch
    );
    const hopOldestStart = oldestDate ? oldestDate.toISOString() : "latest";
    if (hop > 1) {
      console.log(`Hop #${hop} (cap=${HOP_TWEET_CAP}): query="${curQuery}"`);
    }

    const page = await context.newPage();
    let lastBatchTime = Date.now();
    let searchResponses = 0;
    let emptyBatches = 0;
    let rateLimited = false;
    let consecutive429 = 0;
    let hopAdded = 0;

    page.on("response", async (resp) => {
      const url = resp.url();
      if (!url.includes("SearchTimeline")) return;
      searchResponses++;
      const status = resp.status();
      if (status === 429) {
        rateLimited = true;
        consecutive429++;
        return;
      }
      if (status !== 200) {
        console.log(`  [HTTP ${status}] on SearchTimeline`);
        return;
      }
      consecutive429 = 0;
      rateLimited = false;
      try {
        const js = await resp.json();
        const batch = extractTweetsFromGraphQL(js);
        let added = 0;
        for (const tw of batch) {
          if (tw.created_at) {
            const dt = new Date(tw.created_at);
            if (!isNaN(dt.getTime())) {
              if (!oldestDate || dt < oldestDate) {
                oldestDate = dt;
                oldestId = tw.id;
              }
              if (dt < MIN_DATE) reachedCutoff = true;
            }
          }
          if (!seen.has(tw.id)) {
            seen.set(tw.id, tw);
            added++;
            hopAdded++;
          }
        }
        const oldStr = oldestDate ? oldestDate.toISOString().slice(0, 19) : "?";
        if (added > 0) {
          lastBatchTime = Date.now();
          emptyBatches = 0;
          console.log(
            `  [SearchTimeline #${searchResponses}] +${added} (hop=${hopAdded}/${HOP_TWEET_CAP}, total=${seen.size}, oldest=${oldStr})`
          );
        } else if (batch.length === 0) {
          emptyBatches++;
        }
      } catch (e) {
        console.log(`  [parse err] ${e.message}`);
      }
    });

    const searchUrl = `https://x.com/search?q=${encodeURIComponent(
      curQuery
    )}&src=typed_query&f=live`;
    console.log(`Navigating to: ${searchUrl}`);
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(5500);

    const curUrl = page.url();
    const title = await page.title();

    if (
      curUrl.includes("/login") ||
      curUrl.includes("/i/flow/login") ||
      curUrl.includes("mode=login")
    ) {
      console.error(
        "BLOCKED: Redirected to login — auth_token/ct0 is invalid or expired."
      );
      await page.close();
      saveCsv(OUT_CSV, seen);
      await browser.close();
      process.exit(2);
    }
    if (
      curUrl.includes("/account/access") ||
      /captcha|arkose|challenge|verify/i.test(title)
    ) {
      console.error(
        "BLOCKED: X presented an anti-bot/verification challenge. Stopping."
      );
      await page.close();
      saveCsv(OUT_CSV, seen);
      await browser.close();
      process.exit(3);
    }

    let staleScrolls = 0;
    let prevSize = seen.size;

    while (
      seen.size < LIMIT &&
      hopAdded < HOP_TWEET_CAP &&
      staleScrolls < MAX_STALE &&
      !reachedCutoff &&
      emptyBatches < 5
    ) {
      if (rateLimited) {
        const waitSec =
          COOLDOWN_STEPS_SEC[
            Math.min(consecutive429 - 1, COOLDOWN_STEPS_SEC.length - 1)
          ];
        console.log(
          `  [429 #${consecutive429}] Rate limited — waiting ${waitSec}s until X allows requests again...`
        );
        saveCsv(OUT_CSV, seen);
        rateLimited = false;
        await page.waitForTimeout(waitSec * 1000);
        lastBatchTime = Date.now();
        staleScrolls = 0;
        try {
          const retryBtn = page
            .locator('button:has-text("Retry"), span:has-text("Retry")')
            .first();
          if (await retryBtn.isVisible({ timeout: 1000 })) {
            await retryBtn.click();
            await page.waitForTimeout(3000);
          }
        } catch (_) {}
        continue;
      }

      await page.evaluate(() => window.scrollBy(0, 2600));
      await page.waitForTimeout(3000);

      if (seen.size === prevSize) {
        staleScrolls++;
        if (staleScrolls % 3 === 0) {
          await page.evaluate(() => window.scrollBy(0, -1400));
          await page.waitForTimeout(1500);
          await page.evaluate(() =>
            window.scrollTo(0, document.body.scrollHeight)
          );
          try {
            const retryBtn = page
              .locator('button:has-text("Retry"), span:has-text("Retry")')
              .first();
            if (await retryBtn.isVisible({ timeout: 600 }))
              await retryBtn.click();
          } catch (_) {}
          await page.waitForTimeout(2500);
        }
      } else {
        staleScrolls = 0;
        prevSize = seen.size;
      }

      if (!rateLimited && Date.now() - lastBatchTime > IDLE_TIMEOUT_MS) break;
    }

    await page.close();
    saveCsv(OUT_CSV, seen);

    prevUntilEpoch = untilEpoch;
    if (seen.size >= LIMIT || reachedCutoff) break;
    if (hopAdded === 0) {
      zeroHopStreak++;
      if (zeroHopStreak >= 2) {
        console.log(
          `No older tweets returned before ${hopOldestStart}; stopping hops.`
        );
        break;
      }
    } else {
      zeroHopStreak = 0;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }

  const totalSaved = saveCsv(OUT_CSV, seen);
  const oldStr = oldestDate ? oldestDate.toISOString() : null;
  const reason = reachedCutoff
    ? `cutoff_${MIN_DATE.toISOString().slice(0, 10)}`
    : seen.size >= LIMIT
    ? `limit_${LIMIT}`
    : "exhausted";
  console.log(
    `DONE: saved ${totalSaved} tweets to ${OUT_CSV} (oldest=${oldStr}, stop=${reason})`
  );
  await browser.close();
})();
