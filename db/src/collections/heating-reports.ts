import { isDeepStrictEqual } from "node:util";
import {
  HeatingReportDateSchema,
  HeatingReportsQuerySchema,
  HeatingReportIdSchema,
  HeatingReportSchema,
  InvalidHeatingReportQuery,
  canonicalHeatingJson,
  type HeatingReportFilters,
  z,
  type HeatingReport,
} from "@oboapp/shared";
import type { DbClient } from "../types";

export const HEATING_REPORTS_COLLECTION = "heatingReports";
// Limit transfer and backend memory even for reports containing large zone geometries.
const MAX_REPORT_BYTES = 768 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024 - 1024;
const READ_BATCH_SIZE = 8;

type ReportInput = Omit<HeatingReport, "payload"> & { payload: Record<string, unknown> };

function position(report: HeatingReport): string {
  return [report.reportDate, report.observedAt, report.id].join("|");
}

function makePrefix(filters: HeatingReportFilters): string {
  const values: string[] = [filters.source];
  if (filters.dataset) {
    values.push(filters.dataset);
  }
  if (filters.reportDate) {
    values.push(filters.reportDate);
  }
  return values.join("|") + "|";
}

function createCursor(filters: HeatingReportFilters, report: HeatingReport): string {
  const scope = [filters.source, filters.dataset ?? null, filters.reportDate ?? null];
  return Buffer.from(JSON.stringify([...scope, position(report)])).toString("base64url");
}

function readCursor(filters: HeatingReportFilters, cursor: string): string {
  const cursorShape = z.tuple([
    z.literal(filters.source),
    z.literal(filters.dataset ?? null),
    z.literal(filters.reportDate ?? null),
    z.string(),
  ]);
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) {
      throw new Error();
    }
    const [, , , sortPosition] = cursorShape.parse(JSON.parse(bytes.toString("utf8")));
    const [date, time, id] = z.tuple([
      HeatingReportDateSchema, z.iso.datetime({ precision: 3 }), HeatingReportIdSchema,
    ]).parse(sortPosition.split("|"));
    if (filters.reportDate && date !== filters.reportDate) {
      throw new Error();
    }
    return makePrefix({ source: filters.source, dataset: filters.dataset }) + [date, time, id].join("|");
  } catch {
    throw new InvalidHeatingReportQuery("Invalid cursor for this query");
  }
}

function readRecord(row: Record<string, unknown>): HeatingReport {
  if (typeof row.payloadJson !== "string") {
    throw new Error("Missing stored heating report payload");
  }
  const record = HeatingReportSchema.parse({ ...row, payload: JSON.parse(row.payloadJson) });
  const suffix = position(record);
  if (
    row.bySource !== [record.source, suffix].join("|") ||
    row.byDataset !== [record.source, record.dataset, suffix].join("|") ||
    (row._id !== undefined && row._id !== record.id)
  ) {
    throw new Error("Stored heating report does not match its index");
  }
  return record;
}

function sameVersion(stored: HeatingReport, candidate: HeatingReport): boolean {
  return isDeepStrictEqual({ ...stored, observedAt: candidate.observedAt }, candidate);
}

export class HeatingReportsRepository {
  constructor(private readonly db: DbClient) {}

  async findById(id: string): Promise<HeatingReport | null> {
    const row = await this.db.findOne(HEATING_REPORTS_COLLECTION, HeatingReportIdSchema.parse(id));
    return row && readRecord(row);
  }

  async saveIfNew(input: ReportInput): Promise<boolean> {
    const record = HeatingReportSchema.parse(input);
    record.observedAt = new Date(record.observedAt).toISOString();
    const suffix = position(record);
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_REPORT_BYTES) {
      throw new Error("Heating report exceeds the 768 KiB per-record limit");
    }
    const { payload, ...metadata } = record;
    try {
      await this.db.createOne(HEATING_REPORTS_COLLECTION, {
        ...metadata,
        // Both adapters store arbitrary JSON without interpreting keys or nested arrays.
        payloadJson: canonicalHeatingJson(payload),
        bySource: record.source + "|" + suffix,
        byDataset: [record.source, record.dataset, suffix].join("|"),
      }, record.id);
      return true;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : null;
      if (code !== 6 && code !== 11000 && code !== "already-exists") {
        throw error;
      }
      const stored = await this.findById(record.id);
      if (!stored || !sameVersion(stored, record)) {
        throw new Error("Heating report ID already used for different content");
      }
      return false;
    }
  }

  async list(input: HeatingReportFilters): Promise<{ reports: HeatingReport[]; nextCursor: string | null }> {
    const parsed = HeatingReportsQuerySchema.safeParse(input);
    if (!parsed.success) {
      throw new InvalidHeatingReportQuery("Invalid heating report filters");
    }
    const filters = parsed.data;
    if (filters.id) {
      const row = await this.findById(filters.id);
      const matches = row && row.source === filters.source &&
        (!filters.dataset || row.dataset === filters.dataset) &&
        (!filters.reportDate || row.reportDate === filters.reportDate);
      return { reports: matches ? [row] : [], nextCursor: null };
    }
    const prefix = makePrefix(filters);
    const field = filters.dataset ? "byDataset" : "bySource";
    // Each index orders one publisher's reports by report day, observation time and unique ID.
    // The upper bound sorts after every ASCII date or timestamp in this prefix.
    let upperBound = filters.cursor ? readCursor(filters, filters.cursor) : prefix + "~";
    const reports: HeatingReport[] = [];
    let bytes = 0;
    for (;;) {
      const readLimit = Math.min(READ_BATCH_SIZE, filters.limit + 1 - reports.length);
      const rows = await this.db.findMany(HEATING_REPORTS_COLLECTION, {
        where: [
          { field, op: ">=", value: prefix },
          { field, op: "<", value: upperBound },
        ],
        orderBy: [{ field, direction: "desc" }],
        limit: readLimit,
      });
      for (const row of rows) {
        const report = readRecord(row);
        bytes += Buffer.byteLength(JSON.stringify(report)) + 1;
        const last = reports.at(-1);
        if (last && (bytes > MAX_PAGE_BYTES || reports.length === filters.limit)) {
          return { reports, nextCursor: createCursor(filters, last) };
        }
        reports.push(report);
        upperBound = makePrefix({ source: report.source, dataset: filters.dataset }) + position(report);
      }
      if (rows.length < readLimit) {
        return { reports, nextCursor: null };
      }
    }
  }
}
