import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { GoogleGenAI } from "@google/genai";
import seedIssues from "./_seed-issues.json" with { type: "json" };

interface RssItem {
  title: string;
  description: string;
  pubDate: string;
  link: string;
}

interface ChronicleIssue {
  id: string;
  dateLabel: string;
  market: {
    usdJpy: string;
    jpyTwd: number;
    jpyTwdDisplay: string;
    jpyTwdChange: string;
    highlightLabel: string;
    highlightValue: string;
    eurJpy: string;
    fxSummary: string;
    fxSummaryJp: string;
    fxDateRange: string;
    fxChartLabels: string[];
    fxChartValues: number[];
  };
  stories: Array<Record<string, unknown>>;
  impacts: Array<Record<string, unknown>>;
  vocab: Array<Record<string, unknown>>;
  grammar: Record<string, unknown>;
  collocations: Array<Record<string, unknown>>;
  dailyCollocations: Array<Record<string, unknown>>;
  adverbs: Array<Record<string, unknown>>;
  dailyConversations: Array<Record<string, unknown>>;
}

function getTaipeiDateInfo(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(now);

  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;

  const year = map.year;
  const month = map.month;
  const day = map.day;
  const id = `${year}-${month}-${day}`;

  const jpWeekMap: Record<string, string> = {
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

function stripTags(raw: string): string {
  return raw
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

function parseRssItems(xml: string, limit = 6): RssItem[] {
  const items: RssItem[] = [];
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
      items.push({ title, description: description.slice(0, 260), pubDate, link });
    }
    if (items.length >= limit) break;
  }
  return items;
}

function filterFreshItems(items: RssItem[], maxAgeHours = 96): RssItem[] {
  const now = Date.now();
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
  return items.filter((it) => {
    if (!it.pubDate) return true;
    const parsed = Date.parse(it.pubDate);
    if (Number.isNaN(parsed)) return true;
    return now - parsed <= maxAgeMs;
  });
}

async function fetchRssSafe(
  url: string,
  limit = 6,
  maxAgeHours = 96
): Promise<RssItem[]> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "JapanEconomicChronicleBot/1.0" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const parsed = parseRssItems(xml, Math.max(limit * 2, 12));
    const fresh = filterFreshItems(parsed, maxAgeHours);
    return fresh.slice(0, limit);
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
    const data = (await res.json()) as {
      rates?: Record<string, number>;
      time_last_update_utc?: string;
    };
    const rates = data.rates || {};
    const jpyTwd = Number((rates.TWD || 0.205).toFixed(4));
    const usdJpy = Number((1 / (rates.USD || 1 / 160.5)).toFixed(2));
    const eurJpy = Number((1 / (rates.EUR || 1 / 174.5)).toFixed(2));
    return {
      jpyTwd,
      usdJpy,
      eurJpy,
      updatedUtc: data.time_last_update_utc || new Date().toISOString(),
    };
  } catch (err) {
    console.error("FX fetch failed, using fallback:", err);
    return {
      jpyTwd: 0.205,
      usdJpy: 160.5,
      eurJpy: 174.5,
      updatedUtc: new Date().toISOString(),
    };
  }
}

function extractJsonObject(text: string): string {
  const cleaned = text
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

function ensurePrefix(id: unknown, prefix: string, fallback: string): string {
  const raw = typeof id === "string" && id.trim() ? id.trim() : fallback;
  return raw.startsWith(prefix) ? raw : `${prefix}${raw}`;
}

export default async (_req: Request, _context: Context) => {
  const store = getStore("chronicle-issues");
  const today = getTaipeiDateInfo();
  const todayId = today.id;
  const issueKey = `issue-${todayId}`;
  const lockKey = `lock-${todayId}`;

  // 1. Collect all existing issues (Blobs + static seed; curated seed overrides same ID)
  const existingMap = new Map<string, ChronicleIssue>();
  const listed = await store.list({ prefix: "issue-" });
  for (const b of listed.blobs) {
    const item = (await store.get(b.key, {
      type: "json",
    })) as ChronicleIssue | null;
    if (item?.id) existingMap.set(item.id, item);
  }

  if (Array.isArray(seedIssues)) {
    for (const iss of seedIssues as ChronicleIssue[]) {
      if (iss?.id) existingMap.set(iss.id, iss);
    }
  }

  // Idempotency guard: if today's issue already exists, do not burn AI credits
  if (existingMap.has(todayId)) {
    console.log(`[chronicle] Issue ${todayId} already exists. Skipping.`);
    return;
  }

  // Atomic per-day lock to prevent duplicate concurrent runs
  const lockRes = await store.set(lockKey, new Date().toISOString(), {
    onlyIfNew: true,
  });
  if (!lockRes.modified) {
    console.log(`[chronicle] Lock ${lockKey} already held. Skipping.`);
    return;
  }

  try {
    // 2. Calculate next issue number & 4-day FX history
    const sortedPrev = Array.from(existingMap.values()).sort((a, b) =>
      b.id.localeCompare(a.id)
    );
    const nextNum = sortedPrev.length + 1;
    const paddedNum = String(nextNum).padStart(3, "0");
    const dateLabel = `${today.year}年${today.monthInt}月${today.dayInt}日（${today.weekdayJp}）第${paddedNum}號`;

    // 3. Fetch live RSS from 4 official Japanese sources + live FX in parallel
    // Use NHK ONE live RSS (news.web.nhk) instead of frozen www3.nhk.or.jp, with Google News fallback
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
        120
      ),
      fetchRssSafe("https://www.asahi.com/rss/asahi/business.rdf", 6, 96),
      fetchRssSafe("https://www.asahi.com/rss/asahi/newsheadlines.rdf", 4, 96),
      fetchLiveFx(),
    ]);

    const nhkFeed =
      nhkEcon.length + nhkMain.length >= 2
        ? [...nhkEcon.slice(0, 5), ...nhkMain.slice(0, 3)]
        : [...nhkEcon, ...nhkMain, ...nhkGoogleFallback].slice(0, 8);

    const prevIssue = sortedPrev[0];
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

    const recentUsedItems = sortedPrev.slice(0, 4).map((iss) => ({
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

    const formatFeed = (items: RssItem[]) =>
      items
        .map(
          (it, i) =>
            `${i + 1}. [${it.pubDate}] ${it.title}${it.description ? ` — ${it.description}` : ""}`
        )
        .join("\n");

    const prompt = `你是「日經時事・日本語朝刊」主編（JLPT N2 專業日語與日本財經編譯）。請嚴格根據下方今日即時抓取的官方日本新聞 RSS 與最新匯率數據，產出今日刊期（${dateLabel}，id: "${todayId}"）的完整單一 JSON 物件（不可輸出任何 Markdown 說明文字，只輸出純 JSON）。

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

【近期已出過之新聞標題、單字/文法/副詞（嚴禁重複同一則新聞事件或相同詞彙）】
${JSON.stringify(recentUsedItems)}

【嚴格 JSON 結構與品質要求】
1. 頂層鍵值：{ id, dateLabel, market, stories, impacts, vocab, grammar, collocations, dailyCollocations, adverbs, dailyConversations }。
2. market: { usdJpy, jpyTwd (數字 ${fx.jpyTwd}), jpyTwdDisplay ("${fx.jpyTwd.toFixed(4)}"), jpyTwdChange ("${jpyTwdChange}"), highlightLabel, highlightValue, eurJpy, fxSummary (繁體中文), fxSummaryJp (自然日文), fxDateRange, fxChartLabels, fxChartValues }。
3. stories（必須剛好 4 則，sourceKey 依序為 "NHK", "NIKKEI", "NIKKEI_BIZ", "ASAHI"）：
   - 第 1 則設 hasHeroArt: true, heroImage: "./assets/hero-nihonbashi.png", artCaption, artCaptionJp；其餘設 hasHeroArt: false。
   - 每則含：id ("${todayId}-..."), sourceKey, sourceBadge, sourceBadgeJp, category, publishedAt, headline, headlineJp, subheadline, subheadlineJp, officialUrl ("https://news.web.nhk" / "https://www.nikkei.com/" / "https://business.nikkei.com/" / "https://www.asahi.com/"), portalUrl, summaryPoints (3點繁中), summaryPointsJp (3點日文), jpHtml (附精確 <ruby>漢字<rt>ふりがな</rt></ruby> 的 2-3 句日文新聞精讀段落，重點詞用 <span class="vocab-highlight">...</span> 標註), jpPlain (無標籤純日文), zhTranslation (繁中對照)。
4. impacts（剛好 4 張，category 依序 "fx", "travel", "law", "attitude"）：
   - 每張含：id ("${todayId}-impact-..."), category, badge, badgeJp, jpTag, level, levelJp, levelColor ("crimson"|"navy"|"olive"), headline, headlineJp, summary, summaryJp, actions (2點繁中), actionsJp (2點日文)。
5. vocab（剛好 5 個新聞單字）：
   - 每項含：id ("${todayId}-voc-..."), word, reading, pos, meaning, meaningJp, continuation (前後接續詞性與助詞), exampleHtml (含 <ruby> 與 <strong> 標示，必須為道地日本新聞/辭典語句), examplePlain, exampleZh, sourceNote。
6. grammar（1 個 JLPT N2 核心新聞文法）：
   - 含：id ("${todayId}-gram-..."), pattern, reading, level ("JLPT N2 核心新聞句型"), meaning, meaningJp, continuation, nuance, nuanceJp, examples (2句，每句含 html 附<ruby>, plain, zh), quiz ({ prompt, promptJp, options (3個選項陣列), correctIndex (0/1/2), explanation, explanationJp })。
7. collocations（剛好 5 個新聞高頻搭配詞）：
   - 每項含：id ("${todayId}-col-..."), phrase, reading, structure, meaning, meaningJp, tip, tipJp, examplePlain, exampleZh。
8. dailyCollocations（剛好 5 個日本母語者日常生活口語搭配詞，自然道地不生硬）：
   - 每項含：id ("${todayId}-dcol-..."), scene, sceneJp, phrase, reading, structure, meaning, meaningJp, tip, tipJp, examplePlain, exampleZh。
9. adverbs（剛好 5 個實用副詞，涵蓋呼應副詞與新聞/口語高頻副詞）：
   - 每項含：id ("${todayId}-adv-..."), category, categoryJp, word, reading, meaning, meaningJp, cooccurrence (呼應與搭配規則), tip, tipJp, exampleHtml (含 <ruby> 與 <strong>), examplePlain, exampleZh, sourceNote。
10. dailyConversations（剛好 2 則日本人平時真實生活對話，如職場、超商、咖啡廳、電車、餐廳、朋友聚會等）：
   - 每則含：id ("${todayId}-conv-1"/"${todayId}-conv-2"), scene, sceneJp, register, registerJp, title, titleJp, lines (剛好 4 句來回對話，每句含 speaker, speakerJp, jpHtml 附<ruby>, jpPlain, zh), keyPhrase, note, noteJp。
11. 全文中文請使用台灣繁體中文，所有日文 <ruby> 讀音務必精準正確。`;

    const genAI = new GoogleGenAI({});
    let rawOutput = "";
    let modelUsed = "gemini-3.8-flash";

    try {
      const resp = await genAI.models.generateContent({
        model: modelUsed,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          temperature: 0.35,
        },
      });
      rawOutput = resp.text || "";
    } catch (firstErr) {
      console.warn(`Primary model ${modelUsed} failed, trying fallback:`, firstErr);
      modelUsed = "gemini-flash-latest";
      const resp = await genAI.models.generateContent({
        model: modelUsed,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          temperature: 0.35,
        },
      });
      rawOutput = resp.text || "";
    }

    const issue = JSON.parse(extractJsonObject(rawOutput)) as ChronicleIssue;

    // 4. Strictly enforce structural invariants & ID prefixes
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

    if (!Array.isArray(issue.stories) || issue.stories.length < 4) {
      throw new Error("Generated issue missing 4 stories");
    }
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

    // 5. Persist into Netlify Blobs (never overwrites old dates!)
    await store.setJSON(issueKey, issue);
    await store.setJSON("meta-last-run", {
      todayId,
      dateLabel,
      status: "ok",
      modelUsed,
      ranAt: new Date().toISOString(),
      storiesCount: issue.stories.length,
    });

    console.log(
      `[chronicle] Successfully generated & saved ${todayId} (${dateLabel}) using ${modelUsed}`
    );
  } catch (err) {
    console.error(`[chronicle] Generation failed for ${todayId}:`, err);
    await store.delete(lockKey).catch(() => {});
    await store
      .setJSON("meta-last-run", {
        todayId,
        status: "error",
        error: String(err),
        ranAt: new Date().toISOString(),
      })
      .catch(() => {});
    throw err;
  }
};

export const config: Config = {
  background: true,
  path: "/api/internal/generate-issue",
};
