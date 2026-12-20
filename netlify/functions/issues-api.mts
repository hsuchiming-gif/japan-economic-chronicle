import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import seedIssues from "./_seed-issues.json" with { type: "json" };

interface ChronicleIssue {
  id: string;
  dateLabel?: string;
  [key: string]: unknown;
}

export default async (_req: Request, _context: Context) => {
  const byId = new Map<string, ChronicleIssue>();

  let lastCloudRun: unknown = null;

  try {
    const store = getStore("chronicle-issues");
    const listed = await store.list({ prefix: "issue-" });

    await Promise.all(
      listed.blobs.map(async (blob) => {
        try {
          const item = (await store.get(blob.key, {
            type: "json",
          })) as ChronicleIssue | null;
          if (item && typeof item.id === "string" && item.id) {
            byId.set(item.id, item);
          }
        } catch (err) {
          console.error(`Failed to read blob ${blob.key}:`, err);
        }
      })
    );

    lastCloudRun = await store.get("meta-last-run", { type: "json" });
  } catch (err) {
    console.error("Failed to read Netlify Blobs store:", err);
  }

  // Curated static seed takes precedence over Blobs when the same date ID exists
  if (Array.isArray(seedIssues)) {
    for (const iss of seedIssues as ChronicleIssue[]) {
      if (iss && typeof iss.id === "string" && iss.id) {
        byId.set(iss.id, iss);
      }
    }
  }

  const issues = Array.from(byId.values()).sort((a, b) =>
    String(b.id).localeCompare(String(a.id))
  );

  return Response.json(
    {
      issues,
      count: issues.length,
      latestId: issues[0]?.id ?? null,
      cloudAutoUpdate: true,
      schedule: "CRON_TZ=Asia/Taipei 0 10 * * * (02:00 UTC)",
      lastCloudRun,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=30, must-revalidate",
      },
    }
  );
};

export const config: Config = {
  path: "/api/issues",
  method: "GET",
};
