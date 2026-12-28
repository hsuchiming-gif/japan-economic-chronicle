import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import { jsonrepair } from "jsonrepair";

const root = process.cwd();
const issuesPath = path.join(root, "data", "issues.js");
const args = new Set(process.argv.slice(2));
const force = args.has("--force");
const dryRun = args.has("--dry-run");

function getTaipeiDateInfo(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(now);

  const map = {};
  for (const p of parts) map[p.type] = p.value;

  const year = map.year;
  const month = map.month;
  const day = map.day;
  const id = `${year}-${month}-${day}`;

  const jpWeekMap = {
    Sun: "日",
    Mon: "月",
    Tue: "火",
    Wed: "水",
    Thu: "木",
    Fri: "金",
    Sat: "土",
  };
  const weekdayJp = jpWeekMap[map.weekday] || "";
  const monthInt = Number(month);
  const dayInt = Number(day);
  const shortLabel = `${month}/${day}`;

  return { id, year, month, day, monthInt, dayInt, weekdayJp, shortLabel };
}

function stripTags(raw) {
  return String(raw || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRssItems(xml, limit = 12) {
  const items = [];
  const itemMatches = xml.matchAll(/<item[\s\S]*?>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    const block = m[1];
    const title = stripTags(
      (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || ""
    );
    const description = stripTags(
      (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || ""
    );
    const pubDate = stripTags(
      (block.match(/<(?:pubDate|dc:date)>([\s\S]*?)<\/(?:pubDate|dc:date)>/i) ||
        [])[1] || ""
    );
    const link = stripTags(
      (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || ""
    );
    if (title) {
      items.push({
        title,
        description: description.slice(0, 260),
        pubDate,
        link,
      });
    }
    if (items.length >= limit) break;
  }
  return items;
}

function filterFreshItems(items, maxAgeHours = 96) {
  const now = Date.now();
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
  return items.filter((it) => {
    if (!it.pubDate) return true;
    const parsed = Date.parse(it.pubDate);
    if (Number.isNaN(parsed)) return true;
    return now - parsed <= maxAgeMs;
  });
}

async function fetchRssSafe(url, limit = 6, maxAgeHours = 96) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "JapanEconomicChronicleBot/1.0" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const parsed = parseRssItems(xml, Math.max(limit * 2, 12));
    return filterFreshItems(parsed, maxAgeHours).slice(0, limit);
  } catch (err) {
    console.error(`RSS fetch failed for ${url}:`, err);
    return [];
  }
}

async function fetchLiveFx() {
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/JPY", {
      headers: { "User-Agent": "JapanEconomicChronicleBot/1.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`FX HTTP ${res.status}`);
    const data = await res.json();
    const rates = data.rates || {};
    if (!rates.TWD || !rates.USD || !rates.EUR) {
      throw new Error("Incomplete FX payload from open.er-api.com");
    }
    const jpyTwd = Number(rates.TWD.toFixed(4));
    const usdJpy = Number((1 / rates.USD).toFixed(2));
    const eurJpy = Number((1 / rates.EUR).toFixed(2));
    return {
      jpyTwd,
      usdJpy,
      eurJpy,
      updatedUtc: data.time_last_update_utc || new Date().toISOString(),
    };
  } catch (err) {
    console.warn("Primary FX API failed, trying Frankfurter fallback:", err?.message || err);
    try {
      const res2 = await fetch("https://api.frankfurter.app/latest?from=JPY&to=USD,EUR", {
        headers: { "User-Agent": "JapanEconomicChronicleBot/1.0" },
        signal: AbortSignal.timeout(10000),
      });
      if (!res2.ok) throw new Error(`FX2 HTTP ${res2.status}`);
      const data2 = await res2.json();
      const usdJpy = Number((1 / (data2?.rates?.USD || 1 / 161.5)).toFixed(2));
      const eurJpy = Number((1 / (data2?.rates?.EUR || 1 / 173.0)).toFixed(2));
      return {
        jpyTwd: 0.204,
        usdJpy,
        eurJpy,
        updatedUtc: data2?.date || new Date().toISOString(),
      };
    } catch (err2) {
      console.error("All FX APIs failed, using static fallback:", err2?.message || err2);
      return {
        jpyTwd: 0.204,
        usdJpy: 161.5,
        eurJpy: 173.0,
        updatedUtc: new Date().toISOString(),
      };
    }
  }
}

function extractJsonObject(text) {
  const cleaned = String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("AI response did not contain a valid JSON object");
  }
  return cleaned.slice(start, end + 1);
}

function parseIssueJson(text) {
  const jsonStr = extractJsonObject(text);
  try {
    return JSON.parse(jsonStr);
  } catch (firstErr) {
    // Use jsonrepair to fix LLM JSON syntax slips (unescaped quotes, missing colons/commas, trailing commas)
    try {
      const sanitized = jsonStr.replace(
        /(<[a-zA-Z][^>\r\n]*?\b(?:class|href|id|style|title|lang|target)=)"([^"\r\n]*)"/g,
        "$1'$2'"
      );
      return JSON.parse(jsonrepair(sanitized));
    } catch {
      try {
        return JSON.parse(jsonrepair(jsonStr));
      } catch {
        throw firstErr;
      }
    }
  }
}

function ensurePrefix(id, prefix, fallback) {
  const raw = typeof id === "string" && id.trim() ? id.trim() : fallback;
  return raw.startsWith(prefix) ? raw : `${prefix}${raw}`;
}

function loadExistingIssues() {
  const raw = fs.readFileSync(issuesPath, "utf8");
  const jsonText = raw
    .replace(/^\s*window\.CHRONICLE_ISSUES\s*=\s*/, "")
    .replace(/;\s*$/, "");
  const parsed = JSON.parse(jsonText);
  if (!Array.isArray(parsed)) {
    throw new Error("data/issues.js must contain an array");
  }
  return parsed;
}

function computeNextIssueNumber(existingIssues) {
  let maxNum = existingIssues.length;
  for (const iss of existingIssues) {
    const m = String(iss?.dateLabel || "").match(/第(\d+)號/);
    if (m) {
      const n = Number(m[1]);
      if (!Number.isNaN(n) && n > maxNum) maxNum = n;
    }
  }
  return maxNum + 1;
}

async function main() {
  const today = getTaipeiDateInfo();
  const todayId = today.id;
  const existingIssues = loadExistingIssues();

  const alreadyExists = existingIssues.some((iss) => iss?.id === todayId);
  if (alreadyExists && !force) {
    console.log(
      `[chronicle] Issue ${todayId} already exists in data/issues.js. Skipping.`
    );
    return;
  }

  // Filter out today's entry only if --force is enabled
  const baseIssues = existingIssues
    .filter((iss) => iss?.id !== todayId)
    .sort((a, b) => String(b.id).localeCompare(String(a.id)));

  const nextNum = alreadyExists
    ? Number(
        (
          String(
            existingIssues.find((iss) => iss?.id === todayId)?.dateLabel || ""
          ).match(/第(\d+)號/) || []
        )[1] || computeNextIssueNumber(baseIssues)
      )
    : computeNextIssueNumber(baseIssues);

  const paddedNum = String(nextNum).padStart(3, "0");
  const dateLabel = `${today.year}年${today.monthInt}月${today.dayInt}日（${today.weekdayJp}）第${paddedNum}號`;

  console.log(`[chronicle] Preparing ${dateLabel} (id: ${todayId})...`);

  // Fetch live RSS from 4 official Japanese sources + live FX in parallel
  const [
    nhkEcon,
    nhkMain,
    nhkGoogleFallback,
    nikkeiRss,
    nikkeiBizRss,
    asahiBiz,
    asahiMain,
    fx,
  ] = await Promise.all([
    fetchRssSafe("https://news.web.nhk/n-data/conf/na/rss/cat5.xml", 6, 96),
    fetchRssSafe("https://news.web.nhk/n-data/conf/na/rss/cat0.xml", 4, 96),
    fetchRssSafe(
      "https://news.google.com/rss/search?q=site:news.web.nhk&hl=ja&gl=JP&ceid=JP:ja",
      6,
      96
    ),
    fetchRssSafe(
      "https://news.google.com/rss/search?q=site:www.nikkei.com&hl=ja&gl=JP&ceid=JP:ja",
      8,
      96
    ),
    fetchRssSafe(
      "https://news.google.com/rss/search?q=site:business.nikkei.com&hl=ja&gl=JP&ceid=JP:ja",
      8,
      336
    ),
    fetchRssSafe("https://www.asahi.com/rss/asahi/business.rdf", 6, 96),
    fetchRssSafe("https://www.asahi.com/rss/asahi/newsheadlines.rdf", 4, 96),
    fetchLiveFx(),
  ]);

  const nhkFeed =
    nhkEcon.length + nhkMain.length >= 2
      ? [...nhkEcon.slice(0, 5), ...nhkMain.slice(0, 3)]
      : [...nhkEcon, ...nhkMain, ...nhkGoogleFallback].slice(0, 8);

  console.log(
    `[chronicle] Fetched feeds -> NHK:${nhkFeed.length}, Nikkei:${nikkeiRss.length}, NikkeiBiz:${nikkeiBizRss.length}, Asahi:${asahiBiz.length + asahiMain.length}, FX: USD/JPY=${fx.usdJpy}, JPY/TWD=${fx.jpyTwd}`
  );

  if (dryRun) {
    console.log("[chronicle] Dry-run complete. Sample NHK headline:", nhkFeed[0]?.title || "(none)");
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Missing GEMINI_API_KEY environment variable. Set it in GitHub Repository Secrets."
    );
  }

  const prevIssue = baseIssues[0];
  const prevLabels = prevIssue?.market?.fxChartLabels || [
    "前3日",
    "前2日",
    "前1日",
  ];
  const prevValues = prevIssue?.market?.fxChartValues || [
    fx.jpyTwd,
    fx.jpyTwd,
    fx.jpyTwd,
  ];
  const fxChartLabels = [...prevLabels.slice(-3), today.shortLabel];
  const fxChartValues = [...prevValues.slice(-3), fx.jpyTwd];

  const prevJpyTwd = prevIssue?.market?.jpyTwd || fx.jpyTwd;
  const pctDiff =
    prevJpyTwd > 0 ? ((fx.jpyTwd - prevJpyTwd) / prevJpyTwd) * 100 : 0;
  const jpyTwdChange = `${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}%`;

  const recentUsedItems = baseIssues.slice(0, 4).map((iss) => ({
    id: iss.id,
    headlines: (iss.stories || []).map((s) => ({
      source: s.sourceKey,
      headline: s.headline,
      headlineJp: s.headlineJp,
    })),
    vocab: (iss.vocab || []).map((v) => v.word),
    grammar: iss.grammar?.pattern,
    adverbs: (iss.adverbs || []).map((a) => a.word),
  }));

  const recentHeadlines = recentUsedItems.flatMap((r) => r.headlines || []);
  const recentVocab = recentUsedItems.flatMap((r) => r.vocab || []);
  const recentGrammar = recentUsedItems.map((r) => r.grammar).filter(Boolean);
  const recentAdverbs = recentUsedItems.flatMap((r) => r.adverbs || []);

  const formatFeed = (items) =>
    items
      .map(
        (it, i) =>
          `${i + 1}. [${it.pubDate}] ${it.title}${it.description ? ` — ${it.description}` : ""}${it.link ? ` (${it.link})` : ""}`
      )
      .join("\n");

  const newsPrompt = `你是「日經時事・日本語朝刊」主編（JLPT N2 專業日語與日本財經編譯）。請嚴格根據下方今日即時抓取的官方日本新聞 RSS 與最新匯率數據，產出今日刊期（${dateLabel}，id: "${todayId}"）的【新聞與市場篇】純 JSON 物件（不可輸出 Markdown 說明文字，只輸出純 JSON）。

【今日基本資訊】
- id: "${todayId}"
- dateLabel: "${dateLabel}"
- 即時匯率：1 USD = ${fx.usdJpy} JPY；1 EUR = ${fx.eurJpy} JPY；1 JPY = ${fx.jpyTwd.toFixed(4)} TWD（漲跌 ${jpyTwdChange}，1 TWD ≈ ${(1 / fx.jpyTwd).toFixed(2)} JPY）
- fxChartLabels: ${JSON.stringify(fxChartLabels)}
- fxChartValues: ${JSON.stringify(fxChartValues)}

【四大官方來源即時新聞摘要】
(1) NHK 官方新聞（経済・主要）：
${formatFeed(nhkFeed)}

(2) 日本經濟新聞（www.nikkei.com）：
${formatFeed(nikkeiRss.slice(0, 6))}

(3) Nikkei Business（business.nikkei.com）：
${formatFeed(nikkeiBizRss.slice(0, 6))}

(4) 朝日新聞（www.asahi.com）：
${formatFeed([...asahiBiz.slice(0, 5), ...asahiMain.slice(0, 3)])}

【近期已出過之新聞標題（嚴禁重複同一則新聞事件）】
${JSON.stringify(recentHeadlines)}

【嚴格 JSON 結構要求】
1. 頂層鍵值：{ id, dateLabel, market, stories, impacts }。
2. market: { usdJpy, jpyTwd (數字 ${fx.jpyTwd}), jpyTwdDisplay ("${fx.jpyTwd.toFixed(4)}"), jpyTwdChange ("${jpyTwdChange}"), highlightLabel, highlightValue, eurJpy, fxSummary (繁體中文), fxSummaryJp (自然日文), fxDateRange, fxChartLabels, fxChartValues }。
3. stories（必須剛好 4 則，sourceKey 依序為 "NHK", "NIKKEI", "NIKKEI_BIZ", "ASAHI"）：
   - 第 1 則設 hasHeroArt: true, heroImage: "./assets/hero-nihonbashi.png", artCaption, artCaptionJp；其餘設 hasHeroArt: false。
   - 每則含：id ("${todayId}-..."), sourceKey, sourceBadge, sourceBadgeJp, category, publishedAt, headline, headlineJp, subheadline, subheadlineJp, officialUrl（優先填入該則新聞的官方連結，或對應官方首頁 "https://news.web.nhk" / "https://www.nikkei.com/" / "https://business.nikkei.com/" / "https://www.asahi.com/"）, portalUrl, summaryPoints (3點繁中), summaryPointsJp (3點日文), jpHtml (附精確 <ruby>漢字<rt>ふりがな</rt></ruby> 的 2-3 句日文新聞精讀段落，重點詞用 <span class='vocab-highlight'>...</span> 標註), jpPlain (無標籤純日文), zhTranslation (繁中對照)。
4. impacts（剛好 4 張，category 依序 "fx", "travel", "law", "attitude"）：
   - 每張含：id ("${todayId}-impact-..."), category, badge, badgeJp, jpTag, level, levelJp, levelColor ("crimson"|"navy"|"olive"), headline, headlineJp, summary, summaryJp, actions (2點繁中), actionsJp (2點日文)。
5. 全文中文請使用台灣繁體中文，所有日文 <ruby> 讀音務必精準正確。所有 HTML 標籤屬性一律使用單引號（例如 <span class='vocab-highlight'>），嚴禁在 JSON 字串值內出現未跳脫的雙引號。`;

  const genAI = new GoogleGenAI({ apiKey });
  // Free-tier compatible high-intelligence Gemini 4 & 3.8 models (no flash-lite; gemini-4-neon requires paid tier)
  const modelCandidates = [
    "gemini-4-hydrogen",
    "gemini-helium",
    "gemini-3.8-flash",
    "gemini-flash-latest",
  ];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const withTimeout = (promise, ms, label) =>
    Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms)
      ),
    ]);

  async function callGeminiJson(promptText, validateFn, partLabel) {
    let lastError = null;
    for (const candidate of modelCandidates) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const resp = await withTimeout(
            genAI.models.generateContent({
              model: candidate,
              contents: promptText,
              config: {
                responseMimeType: "application/json",
                temperature: 0.35,
              },
            }),
            180000,
            `${partLabel}/${candidate}`
          );
          const rawOutput = resp.text || "";
          if (!rawOutput.trim()) {
            throw new Error("Empty model response");
          }
          const parsed = parseIssueJson(rawOutput);
          validateFn(parsed);
          console.log(`[chronicle] ${partLabel} succeeded with ${candidate} (attempt ${attempt}/2)`);
          return { data: parsed, model: candidate };
        } catch (err) {
          lastError = err;
          const msg = String(err?.message || err);
          const status = err?.status;
          const isNotFound = status === 404 || msg.includes("404") || msg.includes("NOT_FOUND");
          const isZeroQuota = msg.includes("limit: 0");
          console.warn(`[chronicle] ${partLabel} ${candidate} (attempt ${attempt}/2) failed:`, msg);
          if (isNotFound || isZeroQuota || attempt === 2) {
            break;
          }
          const delayMs = attempt * 10000;
          console.log(`[chronicle] Waiting ${delayMs / 1000}s before retrying ${candidate}...`);
          await sleep(delayMs);
        }
      }
    }
    throw lastError || new Error(`All Gemini models failed for ${partLabel}`);
  }

  // Part 1: Market, 4 Stories, 4 Impacts
  const part1 = await callGeminiJson(
    newsPrompt,
    (obj) => {
      if (!obj || typeof obj !== "object") throw new Error("Part 1 is not an object");
      if (!Array.isArray(obj.stories) || obj.stories.length < 4) {
        throw new Error("Part 1 missing 4 stories");
      }
      if (!Array.isArray(obj.impacts) || obj.impacts.length < 4) {
        throw new Error("Part 1 missing 4 impacts");
      }
    },
    "Part1(news)"
  );

  const storyContext = part1.data.stories
    .slice(0, 4)
    .map((s, i) => `${i + 1}. [${s.sourceKey}] ${s.headlineJp || s.headline}\n   ${s.jpPlain || ""}`)
    .join("\n");

  // Part 2: Language Learning Supplement
  const studyPrompt = `你是「日經時事・日本語朝刊」JLPT N2 日語學習副刊主編。請根據下方今日四則新聞內容，產出今日（${dateLabel}，id: "${todayId}"）的【日語學習副刊】純 JSON 物件（不可輸出 Markdown 說明文字，只輸出純 JSON）。

【今日新聞摘要（請從中取材單字、文法與新聞搭配詞）】
${storyContext}

【近期已出過之單字/文法/副詞（嚴禁重複）】
${JSON.stringify({
    vocab: recentVocab,
    grammar: recentGrammar,
    adverbs: recentAdverbs,
  })}

【嚴格 JSON 結構要求】
頂層鍵值：{ vocab, grammar, collocations, dailyCollocations, adverbs, dailyConversations }。
1. vocab（剛好 5 個新聞單字）：
   - 每項含：id ("${todayId}-voc-..."), word, reading, pos, meaning, meaningJp, continuation (前後接續詞性與助詞), exampleHtml (含 <ruby> 與 <strong> 標示，必須為道地日本新聞/辭典語句), examplePlain, exampleZh, sourceNote。
2. grammar（1 個 JLPT N2 核心新聞文法）：
   - 含：id ("${todayId}-gram-..."), pattern, reading, level ("JLPT N2 核心新聞句型"), meaning, meaningJp, continuation, nuance, nuanceJp, examples (2句，每句含 html 附<ruby>, plain, zh), quiz ({ prompt, promptJp, options (3個選項陣列), correctIndex (0/1/2), explanation, explanationJp })。
3. collocations（剛好 5 個新聞高頻搭配詞）：
   - 每項含：id ("${todayId}-col-..."), phrase, reading, structure, meaning, meaningJp, tip, tipJp, examplePlain, exampleZh。
4. dailyCollocations（剛好 5 個日本母語者日常生活口語搭配詞，自然道地不生硬）：
   - 每項含：id ("${todayId}-dcol-..."), scene, sceneJp, phrase, reading, structure, meaning, meaningJp, tip, tipJp, examplePlain, exampleZh。
5. adverbs（剛好 5 個實用副詞，涵蓋呼應副詞與新聞/口語高頻副詞）：
   - 每項含：id ("${todayId}-adv-..."), category, categoryJp, word, reading, meaning, meaningJp, cooccurrence (呼應與搭配規則), tip, tipJp, exampleHtml (含 <ruby> 與 <strong>), examplePlain, exampleZh, sourceNote。
6. dailyConversations（剛好 2 則日本人平時真實生活對話，如職場、超商、咖啡廳、電車、餐廳、朋友聚會等）：
   - 每則含：id ("${todayId}-conv-1"/"${todayId}-conv-2"), scene, sceneJp, register, registerJp, title, titleJp, lines (剛好 4 句來回對話，每句含 speaker, speakerJp, jpHtml 附<ruby>, jpPlain, zh), keyPhrase, note, noteJp。
7. 全文中文請使用台灣繁體中文，所有日文 <ruby> 讀音務必精準正確。所有 HTML 標籤屬性一律使用單引號，嚴禁在 JSON 字串值內出現未跳脫的雙引號。`;

  const part2 = await callGeminiJson(
    studyPrompt,
    (obj) => {
      if (!obj || typeof obj !== "object") throw new Error("Part 2 is not an object");
      if (!Array.isArray(obj.vocab) || obj.vocab.length < 5) {
        throw new Error("Part 2 missing 5 vocab items");
      }
      if (!obj.grammar || !Array.isArray(obj.dailyConversations) || obj.dailyConversations.length < 2) {
        throw new Error("Part 2 missing grammar or dailyConversations");
      }
    },
    "Part2(study)"
  );

  const modelUsed = `${part1.model} + ${part2.model}`;
  const issue = {
    ...part1.data,
    ...part2.data,
  };

  // Enforce structural invariants & ID prefixes
  const prefix = `${todayId}-`;
  issue.id = todayId;
  issue.dateLabel = dateLabel;
  issue.market = {
    ...issue.market,
    jpyTwd: fx.jpyTwd,
    jpyTwdDisplay: fx.jpyTwd.toFixed(4),
    jpyTwdChange,
    fxChartLabels,
    fxChartValues,
  };

  issue.stories = issue.stories.slice(0, 4).map((st, idx) => ({
    ...st,
    id: ensurePrefix(st.id, prefix, `story-${idx + 1}`),
    hasHeroArt: idx === 0,
    ...(idx === 0 ? { heroImage: "./assets/hero-nihonbashi.png" } : {}),
  }));

  issue.impacts = (issue.impacts || []).slice(0, 4).map((im, idx) => ({
    ...im,
    id: ensurePrefix(im.id, prefix, `impact-${idx + 1}`),
  }));
  issue.vocab = (issue.vocab || []).slice(0, 5).map((v, idx) => ({
    ...v,
    id: ensurePrefix(v.id, prefix, `voc-${idx + 1}`),
  }));
  if (issue.grammar) {
    issue.grammar.id = ensurePrefix(issue.grammar.id, prefix, "gram-1");
  }
  issue.collocations = (issue.collocations || []).slice(0, 5).map((c, idx) => ({
    ...c,
    id: ensurePrefix(c.id, prefix, `col-${idx + 1}`),
  }));
  issue.dailyCollocations = (issue.dailyCollocations || [])
    .slice(0, 5)
    .map((dc, idx) => ({
      ...dc,
      id: ensurePrefix(dc.id, prefix, `dcol-${idx + 1}`),
    }));
  issue.adverbs = (issue.adverbs || []).slice(0, 5).map((a, idx) => ({
    ...a,
    id: ensurePrefix(a.id, prefix, `adv-${idx + 1}`),
  }));
  issue.dailyConversations = (issue.dailyConversations || [])
    .slice(0, 2)
    .map((cv, idx) => ({
      ...cv,
      id: ensurePrefix(cv.id, prefix, `conv-${idx + 1}`),
    }));

  // Prepend new issue and write back to data/issues.js (preserving all old issues)
  const updatedIssues = [issue, ...baseIssues];
  const outputJs = `window.CHRONICLE_ISSUES = ${JSON.stringify(updatedIssues, null, 2)};\n`;
  fs.writeFileSync(issuesPath, outputJs, "utf8");

  console.log(
    `[chronicle] Saved ${todayId} (${dateLabel}) using ${modelUsed}. Total issues: ${updatedIssues.length}`
  );
}

main().catch((err) => {
  console.error("[chronicle] Fatal error:", err);
  process.exit(1);
});
