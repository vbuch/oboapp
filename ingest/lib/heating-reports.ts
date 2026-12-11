import { createHash } from "node:crypto";
import { SOURCES_COLLECTION, type OboDb } from "@oboapp/db";
import {
  canonicalHeatingJson,
  HeatingReportDateSchema,
  HeatingReportIdSchema,
  HeatingReportSchema,
  type HeatingReport,
} from "@oboapp/shared";
import { encodeDocumentId } from "../crawlers/shared/firestore";
import { getLocality } from "./target-locality";

const SLIDE_CHECKPOINTS = "heatingSlideCheckpoints";

interface HeatingReportMessage {
  title: string;
  text: string;
  publishedOn?: string;
}

export interface HeatingReportInput extends Omit<HeatingReport, "id" | "observedAt" | "payload"> {
  payload: Record<string, unknown>;
  /** Keep each completed reading of a membership manifest, including unchanged polls. */
  capture?: true;
  message?: HeatingReportMessage;
  /** Queue each notice separately when one report contains several articles. */
  messages?: readonly HeatingReportMessage[];
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function evidenceFields(input: HeatingReportInput) {
  const { source, dataset, itemKey, reportDate, sourceUrl, payload } = input;
  return { source, dataset, itemKey, reportDate, sourceUrl, payload };
}

/** Member references identify evidence independently of object field order and capture time. */
export function heatingReportId(input: HeatingReportInput): string {
  return digest(canonicalHeatingJson(evidenceFields(input)));
}

function checkpointId(articleUrl: string, fingerprint: string): string {
  return digest(JSON.stringify(["toplo-bg-news", articleUrl, fingerprint]));
}

async function createOnce(
  db: OboDb,
  collection: string,
  id: string,
  fields: Record<string, unknown>,
): Promise<void> {
  try {
    await db.client.createOne(collection, fields, id);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    if (code !== 6 && code !== 11000 && code !== "already-exists") {
      throw error;
    }
  }
}

/** Preserve publisher evidence before handing eligible text to normal ingestion. */
export function heatingReportSink(db: OboDb | null, now: () => Date = () => new Date()) {
  return {
    async save(input: HeatingReportInput): Promise<void> {
      const evidence = evidenceFields(input);
      const observedAt = now().toISOString();
      const versionId = heatingReportId(input);
      const id = input.capture ? digest(JSON.stringify([versionId, observedAt])) : versionId;
      const report = HeatingReportSchema.parse({ ...evidence, id, observedAt });
      if (!db) {
        return;
      }
      await db.heatingReports.saveIfNew(report);
      // Retry the handoff even if a previous attempt saved only the report.
      const messages = input.messages ?? (input.message ? [input.message] : []);
      for (const message of messages) {
        const publishedOn = HeatingReportDateSchema.parse(message.publishedOn ?? report.reportDate);
        const messageKey = digest(JSON.stringify([
          report.source, report.dataset, report.itemKey, publishedOn, message.title, message.text,
        ]));
        const identity = `urn:obo:heating-message:${messageKey}`;
        await createOnce(db, SOURCES_COLLECTION, encodeDocumentId(identity), {
          url: identity,
          deepLinkUrl: report.sourceUrl,
          sourceType: report.source,
          locality: "bg.sofia",
          heatingReportId: id,
          title: message.title,
          message: message.text,
          datePublished: publishedOn,
          crawledAt: new Date(observedAt),
          processed: false,
        });
      }
    },
    async slideMembers(articleUrl: string, fingerprint: string): Promise<string[] | null> {
      if (!db) {
        return null;
      }
      const marker = await db.client.findOne(SLIDE_CHECKPOINTS, checkpointId(articleUrl, fingerprint));
      if (!marker) {
        return null;
      }
      return HeatingReportIdSchema.array().min(1).parse(marker.memberIds);
    },
    async markSlide(articleUrl: string, fingerprint: string, memberIds: string[]): Promise<void> {
      if (db) {
        await createOnce(db, SLIDE_CHECKPOINTS, checkpointId(articleUrl, fingerprint), {
          articleUrl, fingerprint, memberIds, completedAt: now().toISOString(),
        });
      }
    },
  };
}

export async function createHeatingReportSink(dryRun = false) {
  if (getLocality() !== "bg.sofia") {
    throw new Error("Sofia heating sources require locality bg.sofia");
  }
  if (dryRun) {
    return heatingReportSink(null);
  }
  const { getDb } = await import("./db");
  return heatingReportSink(await getDb());
}
