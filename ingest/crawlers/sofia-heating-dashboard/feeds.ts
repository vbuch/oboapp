import { z } from "zod";
import type { HeatingReportInput } from "../../lib/heating-reports";
import { completeMunicipalReports, reportDay } from "../../lib/municipal-heating";

// These JSON files are fetched by the municipality's own dashboard JavaScript.
// fetchedAt describes the HTTP generator and can change on each request. The
// reporting day comes from items, independently for each feed or historical row.
export const dashboardFeeds = ["bulletin", "outages", "teams", "zones", "schools"] as const;
export type DashboardFeed = typeof dashboardFeeds[number];

const rowSchema = z.record(z.string(), z.json());
type Row = z.infer<typeof rowSchema>;
const rowsSchema = z.array(rowSchema);
const envelope = z.object({ id: z.string(), items: rowSchema }).catchall(z.json());
const SOURCE = "sofia-heating-dashboard";

export function dashboardUrl(feed: DashboardFeed): string {
  return `https://toplo.sofia.bg/data/${feed}.json`;
}

function rowKey(row: Row, feed: DashboardFeed): string {
  if (feed === "teams" && typeof row.n === "number" && Number.isSafeInteger(row.n)) {
    return String(row.n);
  }
  if (typeof row.id === "string" && row.id.trim()) {
    return row.id;
  }
  throw new Error(`Missing stable row ID in municipal ${feed} feed`);
}

function makeReport(feed: DashboardFeed, itemKey: string, date: string, payload: Row): HeatingReportInput {
  return {
    source: SOURCE,
    dataset: feed === "bulletin" ? "station-series" : feed,
    itemKey,
    reportDate: date,
    sourceUrl: dashboardUrl(feed),
    payload,
  };
}

function feedSummary(feed: DashboardFeed, date: string, metadata: Row, envelopeMetadata: Row): HeatingReportInput {
  return makeReport(feed, "summary", date, {
    metadata,
    envelopeMetadata,
  });
}

function stationSeries(items: Row, envelopeMetadata: Row): HeatingReportInput[] {
  const { status, repaired, restoredPlanned, ...metadata } = items;
  const result: HeatingReportInput[] = [];
  // Each row has its own date. For repairs, 'reported' is a separate publication
  // date. Aggregate station counts refer to the whole set of listed addresses.
  for (const [kind, series] of Object.entries({ status, repaired, restoredPlanned })) {
    for (const row of rowsSchema.parse(series)) {
      const date = reportDay(row.date);
      result.push(makeReport("bulletin", `${kind}:${date}`, date, { kind, ...row }));
    }
  }
  return completeMunicipalReports(result, feedSummary("bulletin", reportDay(metadata.asOf), metadata, envelopeMetadata));
}

// Store individual rows so one changed school or repair does not replace the
// other entries. Retain the publisher's nested geometry, precision, statuses,
// estimates, actual restoration times, source files and distinct count units.
export function parseDashboardFeed(feed: DashboardFeed, value: unknown): HeatingReportInput[] {
  const { id, items, fetchedAt: _fetchedAt, ...envelopeMetadata } = envelope.parse(value);
  if (id !== feed) {
    throw new Error(`Expected municipal ${feed} feed, received ${id}`);
  }
  if (feed === "bulletin") {
    return stationSeries(items, envelopeMetadata);
  }
  const rowField = { outages: "events", teams: "items", zones: "zones", schools: "items" }[feed];
  const { [rowField]: content, ...metadata } = items;
  const asOf = feed === "teams" ? metadata.date : metadata.asOf;
  const date = reportDay(asOf);
  const result: HeatingReportInput[] = [];
  const keys = new Set<string>();
  for (const row of rowsSchema.parse(content)) {
    const key = rowKey(row, feed);
    if (keys.has(key)) {
      throw new Error(`Duplicate municipal ${feed} row ID: ${key}`);
    }
    keys.add(key);
    result.push(makeReport(feed, `row:${key}`, date, { asOf, ...row }));
  }
  return completeMunicipalReports(result, feedSummary(feed, date, metadata, envelopeMetadata));
}
