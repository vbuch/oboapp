import { createHash } from "node:crypto";
import {
  canonicalHeatingJson,
  HeatingOutageLinkSchema,
  ToploHeatingIncidentIdSchema,
  type HeatingOutageLink,
} from "@oboapp/shared";
import { createOrReadImmutable } from "../immutable-create";
import type { DbClient } from "../types";

export const HEATING_OUTAGE_LINKS_COLLECTION = "heatingOutageLinks";
const MAX_DECISION_BYTES = 768 * 1024;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toploPrefix(locality: string, incidentId: string): string {
  // JSON preserves the exact publisher ID, including any separators or non-ASCII text.
  return hash(JSON.stringify([locality, incidentId])) + "|";
}

function canonicalDecision(input: unknown): HeatingOutageLink {
  const decision = HeatingOutageLinkSchema.parse(input);
  const candidates = decision.candidates.map((candidate) => {
    return { ...candidate, matchedAddresses: [...new Set(candidate.matchedAddresses)].sort() };
  }).sort((left, right) => {
    // Candidate evidence is a set. Tie-break with the unique report ID.
    if (left.outageId === right.outageId) {
      return left.outageReportId < right.outageReportId ? -1 : 1;
    }
    return left.outageId < right.outageId ? -1 : 1;
  });
  return {
    ...decision,
    candidates,
    startAt: decision.startAt === null ? null : new Date(decision.startAt).toISOString(),
    evaluatedAt: new Date(decision.evaluatedAt).toISOString(),
    toploObservedAt: new Date(decision.toploObservedAt).toISOString(),
    municipalObservedAt: new Date(decision.municipalObservedAt).toISOString(),
  };
}

function byToplo(decision: HeatingOutageLink, id: string): string {
  const prefix = toploPrefix(decision.locality, decision.toploIncidentId);
  // When one feed leads the other, its timestamp can hold evaluatedAt constant across several observations.
  const order = [decision.evaluatedAt, decision.municipalObservedAt, decision.toploObservedAt,
    String(decision.ruleVersion).padStart(16, "0"), id];
  return prefix + order.join("|");
}

function decode(row: Record<string, unknown>, expectedId?: string): HeatingOutageLink {
  if (typeof row.decisionJson !== "string") {
    throw new Error("Missing stored heating outage link decision");
  }
  const decision = canonicalDecision(JSON.parse(row.decisionJson));
  const canonical = canonicalHeatingJson(decision);
  const id = hash(canonical);
  if (
    row.decisionJson !== canonical || row.byToplo !== byToplo(decision, id) ||
    (row._id !== undefined && row._id !== id) || (expectedId !== undefined && expectedId !== id)
  ) {
    throw new Error("Stored heating outage link does not match its content ID or index");
  }
  return decision;
}

export class HeatingOutageLinksRepository {
  constructor(private readonly db: DbClient) {}

  async save(input: HeatingOutageLink): Promise<boolean> {
    const decision = canonicalDecision(input);
    const decisionJson = canonicalHeatingJson(decision);
    if (Buffer.byteLength(decisionJson) > MAX_DECISION_BYTES) {
      throw new Error("Heating outage link exceeds the 768 KiB per-decision limit");
    }
    const id = hash(decisionJson);
    const result = await createOrReadImmutable(this.db, {
      collection: HEATING_OUTAGE_LINKS_COLLECTION,
      id,
      data: { decisionJson, byToplo: byToplo(decision, id) },
      acceptExisting: (row) => {
        decode(row, id);
        return row.decisionJson === decisionJson;
      },
    });
    return result.created;
  }

  async findLatestForToplo(toploIncidentId: string, locality: string): Promise<HeatingOutageLink | null> {
    if (locality !== "bg.sofia") {
      return null;
    }
    const prefix = toploPrefix(locality, ToploHeatingIncidentIdSchema.parse(toploIncidentId));
    const [row] = await this.db.findMany(HEATING_OUTAGE_LINKS_COLLECTION, {
      where: [
        { field: "byToplo", op: ">=", value: prefix },
        { field: "byToplo", op: "<", value: prefix + "~" },
      ],
      orderBy: [{ field: "byToplo", direction: "desc" }],
      limit: 1,
    });
    if (!row) {
      return null;
    }
    const decision = decode(row);
    if (decision.locality !== locality || decision.toploIncidentId !== toploIncidentId) {
      throw new Error("Stored heating outage link does not belong to this incident");
    }
    return decision;
  }
}
