import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import seedIssues from "./_seed-issues.json" with { type: "json" };

function getTaipeiTodayId(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day}`;
}

export default async (req: Request, context: Context) => {
  const body = await req.json().catch(() => ({}));
  const todayId = getTaipeiTodayId();
  console.log(
    `[daily-update] Cron triggered for Taipei date ${todayId}. Next run:`,
    body?.next_run
  );

  // Skip immediately if today's issue is already present
  const inSeed =
    Array.isArray(seedIssues) &&
    seedIssues.some((iss: { id?: string }) => iss?.id === todayId);
  if (inSeed) {
    console.log(`[daily-update] ${todayId} already in static seed. Done.`);
    return;
  }

  const store = getStore("chronicle-issues");
  const existing = await store.get(`issue-${todayId}`);
  if (existing !== null) {
    console.log(`[daily-update] ${todayId} already in Blobs store. Done.`);
    return;
  }

  const baseUrl =
    context.site?.url || "https://japan-economic-chronicle.netlify.app";
  const targetUrl = new URL("/api/internal/generate-issue", baseUrl).toString();

  const res = await fetch(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-chronicle-trigger": "scheduled-cron",
    },
    body: JSON.stringify({ todayId, triggeredAt: new Date().toISOString() }),
  });

  console.log(
    `[daily-update] Triggered background generator (${targetUrl}) -> HTTP ${res.status}`
  );
};

// Runs daily at 02:00 & 02:30 UTC = 10:00 & 10:30 AM Asia/Taipei (idempotent retry, no PC required!)
export const config: Config = {
  schedule: "0,30 2 * * *",
};
