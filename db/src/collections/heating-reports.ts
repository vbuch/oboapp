import { createHash } from "node:crypto";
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
import { createOrReadImmutable } from "../immutable-create";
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

function publisherOutageId(report: HeatingReport): string | undefined {
  if (report.source !== "sofia-heating-dashboard" || report.itemKey === "summary") {
    return undefined;
  }
  let value: unknown;
  if (report.dataset === "teams") {
    value = report.payload.outageId;
  } else if (report.dataset === "outages") {
    value = report.payload.id;
  }
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function outageHash(id: string): string {
  return createHash("sha256").update(id, "utf16le").digest("base64url");
}

function makePrefix(filters: HeatingReportFilters): string {
  const values: string[] = [filters.source];
  if (filters.dataset) {
    values.push(filters.dataset);
  }
  if (filters.outageId) {
    values.push(outageHash(filters.outageId));
  }
  return values.join("|") + "|";
}

function outageIndex(report: HeatingReport): string | undefined {
  const outageId = publisherOutageId(report);
  if (!outageId) {
    return undefined;
  }
  return makePrefix({ source: report.source, dataset: report.dataset, outageId }) + position(report);
}

function cursorScope(filters: HeatingReportFilters): (string | null)[] {
  const scope: (string | null)[] = [filters.source, filters.dataset ?? null, filters.reportDate ?? null];
  if (filters.outageId) {
    scope.push(outageHash(filters.outageId));
  }
  return scope;
}

function createCursor(filters: HeatingReportFilters, report: HeatingReport): string {
  return Buffer.from(JSON.stringify([...cursorScope(filters), position(report)])).toString("base64url");
}

function readCursor(filters: HeatingReportFilters, cursor: string): string {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) {
      throw new Error();
    }
    const scope = z.array(z.string().nullable()).parse(JSON.parse(bytes.toString("utf8")));
    const sortPosition = scope.pop();
    if (typeof sortPosition !== "string" || !isDeepStrictEqual(scope, cursorScope(filters))) {
      throw new Error();
    }
    const [date, time, id] = z.tuple([
      HeatingReportDateSchema, z.iso.datetime({ precision: 3 }), HeatingReportIdSchema,
    ]).parse(sortPosition.split("|"));
    if (filters.reportDate && date !== filters.reportDate) {
      throw new Error();
    }
    return makePrefix(filters) + [date, time, id].join("|");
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
    (row.byOutage !== undefined && row.byOutage !== outageIndex(record)) ||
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

  /** True for a new version. Restoring a missing backend copy keeps the first observation. */
  async saveIfNew(input: ReportInput): Promise<boolean> {
    const record = HeatingReportSchema.parse(input);
    record.observedAt = new Date(record.observedAt).toISOString();
    const suffix = position(record);
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_REPORT_BYTES) {
      throw new Error("Heating report exceeds the 768 KiB per-record limit");
    }
    const { payload, ...metadata } = record;
    const byOutage = outageIndex(record);
    const winner = await createOrReadImmutable(this.db, {
      collection: HEATING_REPORTS_COLLECTION,
      id: record.id,
      data: {
        ...metadata,
        // Both adapters store arbitrary JSON without interpreting keys or nested arrays.
        payloadJson: canonicalHeatingJson(payload),
        bySource: record.source + "|" + suffix,
        byDataset: [record.source, record.dataset, suffix].join("|"),
        ...(byOutage && { byOutage }),
      },
      acceptExisting: (stored) => {
        return sameVersion(readRecord(stored), record);
      },
    });
    return winner.created;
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
        (!filters.reportDate || row.reportDate === filters.reportDate) &&
        (!filters.outageId || publisherOutageId(row) === filters.outageId);
      return { reports: matches ? [row] : [], nextCursor: null };
    }
    const scopePrefix = makePrefix(filters);
    const prefix = filters.reportDate ? scopePrefix + filters.reportDate + "|" : scopePrefix;
    let field = "bySource";
    if (filters.outageId) {
      field = "byOutage";
    } else if (filters.dataset) {
      field = "byDataset";
    }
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
        if (filters.outageId && publisherOutageId(report) !== filters.outageId) {
          throw new Error("Stored heating report does not match the requested outage ID");
        }
        bytes += Buffer.byteLength(JSON.stringify(report)) + 1;
        const last = reports.at(-1);
        if (last && (bytes > MAX_PAGE_BYTES || reports.length === filters.limit)) {
          return { reports, nextCursor: createCursor(filters, last) };
        }
        reports.push(report);
        upperBound = scopePrefix + position(report);
      }
      if (rows.length < readLimit) {
        return { reports, nextCursor: null };
      }
    }
  }
}
