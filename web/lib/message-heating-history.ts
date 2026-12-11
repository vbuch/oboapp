import type { OboDb } from "@oboapp/db";
import { z } from "zod";
import { HeatingReportIdSchema } from "@oboapp/shared";
import { mergeCrewReportDays, type MessageHeatingHistory } from "./heating-crew-history";

const incidentUrl = /^https:\/\/toplo\.bg\/incidents\/([A-Za-z0-9_-]+)$/;
const pageSize = 20;
const teamFeed = { source: "sofia-heating-dashboard", dataset: "teams" } as const;
const manifestIds = HeatingReportIdSchema.array();
const historyCursorSchema = z.strictObject({
  through: z.iso.datetime({ precision: 3 }),
  continuation: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/),
});
type HistoryCursor = z.infer<typeof historyCursorSchema>;
const clockOptions: Intl.DateTimeFormatOptions = {
  dateStyle: "short", timeStyle: "medium", hourCycle: "h23",
};
const sofiaClock = new Intl.DateTimeFormat("en-GB", { ...clockOptions, timeZone: "Europe/Sofia" });
const storedClock = new Intl.DateTimeFormat("en-GB", { ...clockOptions, timeZone: "UTC" });

// Toplo records encode the Sofia clock as UTC. Compare the displayed clocks
// so the same occurrence is recognized in both winter and summer.
function matchesOccurrence(value: unknown, startAt: Date): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  if (!(value instanceof Date) && (typeof value !== "string" || !value.endsWith("Z"))) {
    return false;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && storedClock.format(date) === sofiaClock.format(startAt);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseHeatingHistoryCursor(cursor: string): HistoryCursor | null {
  if (!/^[A-Za-z0-9_-]{1,768}$/.test(cursor)) {
    return null;
  }
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) {
      return null;
    }
    const parsed = historyCursorSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function latestCompletedMembers(db: OboDb, reportDate: string, through: string): Promise<Set<string>> {
  const summary = await db.heatingReports.findLatestMunicipalTeamCapture(reportDate, through);
  const ids = manifestIds.safeParse(summary?.payload.memberIds);
  return new Set(ids.success ? ids.data : []);
}

export async function getMessageHeatingHistory(
  db: OboDb,
  message: Record<string, unknown>,
  cursor?: HistoryCursor,
): Promise<MessageHeatingHistory | null> {
  // Keep the same publication cutoff across pages so a corrected daily report
  // cannot replace only the rows loaded after the first page.
  const through = cursor?.through ?? new Date().toISOString();
  const { source, locality, sourceDocumentId } = message;
  if (
    source !== "toplo-bg" || locality !== "bg.sofia" ||
    typeof sourceDocumentId !== "string" || !sourceDocumentId
  ) {
    return null;
  }
  const document = await db.sources.findById(sourceDocumentId);
  if (document?.sourceType !== source || document.locality !== locality || typeof document.url !== "string") {
    return null;
  }
  const incidentId = incidentUrl.exec(document.url)?.[1];
  if (!incidentId) {
    return null;
  }
  const link = await db.heatingOutageLinks.findLatestForToplo(incidentId, locality);
  if (link?.status !== "matched" || link.candidates.length !== 1 || !link.startAt) {
    return null;
  }
  const start = new Date(link.startAt);
  if (!matchesOccurrence(document.timespanStart, start) || !matchesOccurrence(message.timespanStart, start)) {
    return null;
  }
  const { reports, nextCursor } = await db.heatingReports.list({
    ...teamFeed,
    outageId: link.candidates[0].outageId,
    limit: pageSize,
    ...(cursor && { cursor: cursor.continuation }),
  });
  const retained = reports.filter((report) => report.observedAt <= through);
  const reportDates = new Set(retained.map((report) => report.reportDate));
  const membersByDate = new Map<string, Set<string>>();
  await Promise.all([...reportDates].map(async (reportDate) => {
    membersByDate.set(reportDate, await latestCompletedMembers(db, reportDate, through));
  }));
  const completed = retained.filter((report) => membersByDate.get(report.reportDate)?.has(report.id));
  const days = mergeCrewReportDays(completed.map(({ id, reportDate, payload }) => {
    const entry = { id, work: text(payload.work), location: text(payload.location), equipment: text(payload.equipment) };
    return { reportDate, entries: [entry] };
  }));
  if (days.length === 0 && !nextCursor && !cursor) {
    return null;
  }
  return {
    days,
    nextCursor: nextCursor
      ? Buffer.from(JSON.stringify({ through, continuation: nextCursor })).toString("base64url")
      : null,
  };
}
