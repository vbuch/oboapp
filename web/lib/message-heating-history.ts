import type { OboDb } from "@oboapp/db";
import { HeatingReportIdSchema } from "@oboapp/shared";
import { mergeCrewReportDays, type MessageHeatingHistory } from "./heating-crew-history";

const incidentUrl = /^https:\/\/toplo\.bg\/incidents\/([A-Za-z0-9_-]+)$/;
const pageSize = 20;
const teamFeed = { source: "sofia-heating-dashboard", dataset: "teams" } as const;
const manifestIds = HeatingReportIdSchema.array();
const maxManifestPages = 5;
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

async function latestCompletedMembers(db: OboDb, reportDate: string): Promise<Set<string>> {
  let cursor: string | null = null;
  for (let page = 0; page < maxManifestPages; page++) {
    // The latest record is normally the completed summary. An interrupted
    // collection can leave newer rows, so look past them within a fixed budget.
    const result = await db.heatingReports.list({
      ...teamFeed, reportDate, limit: page === 0 ? 1 : 16, ...(cursor && { cursor }),
    });
    const summary = result.reports.find((report) => report.itemKey === "summary");
    if (summary) {
      const ids = manifestIds.safeParse(summary.payload.memberIds);
      return new Set(ids.success ? ids.data : []);
    }
    if (!result.nextCursor || result.nextCursor === cursor) {
      break;
    }
    cursor = result.nextCursor;
  }
  return new Set();
}

export async function getMessageHeatingHistory(
  db: OboDb,
  message: Record<string, unknown>,
  cursor?: string,
): Promise<MessageHeatingHistory | null> {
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
    outageId: link.candidates[0].outageId, limit: pageSize, ...(cursor && { cursor }),
  });
  const reportDates = new Set(reports.map((report) => report.reportDate));
  const membersByDate = new Map<string, Set<string>>();
  await Promise.all([...reportDates].map(async (reportDate) => {
    membersByDate.set(reportDate, await latestCompletedMembers(db, reportDate));
  }));
  const completed = reports.filter((report) => membersByDate.get(report.reportDate)?.has(report.id));
  const days = mergeCrewReportDays(completed.map(({ id, reportDate, payload }) => {
    const entry = { id, work: text(payload.work), location: text(payload.location), equipment: text(payload.equipment) };
    return { reportDate, entries: [entry] };
  }));
  return days.length > 0 || nextCursor || cursor ? { days, nextCursor } : null;
}
