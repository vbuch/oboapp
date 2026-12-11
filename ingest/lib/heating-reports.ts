import { createHash } from "node:crypto";
import { createOrReadImmutable, SOURCES_COLLECTION, type OboDb } from "@oboapp/db";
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

// A replay can refer to a newer evidence version even when the notice is unchanged.
const noticeIdentityFields = [
  "url", "deepLinkUrl", "sourceType", "locality", "title", "message", "datePublished",
] as const;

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

export type HeatingSlideCheckpoint =
  | { memberIds: string[]; complete: true }
  | { memberIds: string[]; complete: false; transcription: unknown };

interface SlideClaim {
  memberIds: string[];
  transcription: Record<string, unknown>;
}

type HeatingReportStorage = Pick<OboDb, "client" | "heatingReports">;

const slideMemberIdsSchema = HeatingReportIdSchema.array().min(1);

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

function completedSlideId(articleUrl: string, fingerprint: string): string {
  return digest(JSON.stringify(["toplo-bg-news-completed", articleUrl, fingerprint]));
}

function decodeCheckpoint(data: Record<string, unknown>): HeatingSlideCheckpoint {
  const memberIds = slideMemberIdsSchema.parse(data.memberIds);
  // Checkpoints written before claims were introduced were saved after handoff.
  if (typeof data.completedAt === "string") {
    return { memberIds, complete: true };
  }
  if (typeof data.transcriptionJson !== "string") {
    throw new Error("Missing Toplo slide checkpoint transcription");
  }
  const transcription: unknown = JSON.parse(data.transcriptionJson);
  return { memberIds, complete: false, transcription };
}

function saveSlideClaim(
  db: HeatingReportStorage,
  articleUrl: string,
  fingerprint: string,
  data: Record<string, unknown>,
) {
  return createOrReadImmutable(db.client, {
    collection: SLIDE_CHECKPOINTS,
    id: checkpointId(articleUrl, fingerprint),
    data,
    acceptExisting: (stored) => {
      if (stored.articleUrl !== articleUrl || stored.fingerprint !== fingerprint) {
        return false;
      }
      decodeCheckpoint(stored);
      return true;
    },
  });
}

async function saveSlideCompletion(
  db: HeatingReportStorage,
  articleUrl: string,
  fingerprint: string,
  completedAt: string,
) {
  const isMatchingCompletion = (data: Record<string, unknown>) => {
    return data.articleUrl === articleUrl
      && data.fingerprint === fingerprint
      && typeof data.completedAt === "string";
  };
  // A separate completion record keeps the claim immutable across replicas.
  await createOrReadImmutable(db.client, {
    collection: SLIDE_CHECKPOINTS,
    id: completedSlideId(articleUrl, fingerprint),
    data: { articleUrl, fingerprint, completedAt },
    acceptExisting: isMatchingCompletion,
    acceptReplica: isMatchingCompletion,
  });
}

async function withSlideCompletion(
  db: HeatingReportStorage,
  articleUrl: string,
  fingerprint: string,
  checkpoint: HeatingSlideCheckpoint,
): Promise<HeatingSlideCheckpoint> {
  if (checkpoint.complete) {
    return checkpoint;
  }
  const completion = await db.client.findOne(SLIDE_CHECKPOINTS, completedSlideId(articleUrl, fingerprint));
  if (completion) {
    if (completion.articleUrl !== articleUrl
      || completion.fingerprint !== fingerprint
      || typeof completion.completedAt !== "string") {
      throw new Error("Invalid Toplo slide completion marker");
    }
    if (db.client.createImmutableOnBoth) {
      await saveSlideCompletion(db, articleUrl, fingerprint, completion.completedAt);
    }
    return { memberIds: checkpoint.memberIds, complete: true };
  }
  return checkpoint;
}

/** Preserve publisher evidence before handing eligible text to normal ingestion. */
export function heatingReportSink(db: HeatingReportStorage | null, now: () => Date = () => new Date()) {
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
        const notice = {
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
        };
        const matchesNotice = (stored: Record<string, unknown>) => {
          return noticeIdentityFields.every((field) => {
            return stored[field] === notice[field];
          });
        };
        await createOrReadImmutable(db.client, {
          collection: SOURCES_COLLECTION,
          id: encodeDocumentId(identity),
          data: notice,
          acceptExisting: matchesNotice,
          acceptReplica: matchesNotice,
        });
      }
    },
    async getSlideCheckpoint(articleUrl: string, fingerprint: string): Promise<HeatingSlideCheckpoint | null> {
      if (!db) {
        return null;
      }
      const marker = await db.client.findOne(SLIDE_CHECKPOINTS, checkpointId(articleUrl, fingerprint));
      if (!marker) {
        return null;
      }
      const checkpoint = await withSlideCompletion(db, articleUrl, fingerprint, decodeCheckpoint(marker));
      if (!checkpoint.complete && db.client.createImmutableOnBoth) {
        // A previous claim may have reached the primary before the replica was available.
        await saveSlideClaim(db, articleUrl, fingerprint, {
          articleUrl,
          fingerprint,
          memberIds: marker.memberIds,
          transcriptionJson: marker.transcriptionJson,
        });
      }
      return checkpoint;
    },
    async claimSlide(articleUrl: string, fingerprint: string, claim: SlideClaim): Promise<HeatingSlideCheckpoint> {
      const memberIds = slideMemberIdsSchema.parse(claim.memberIds);
      if (!db) {
        return { memberIds, complete: false, transcription: claim.transcription };
      }
      const { created, data } = await saveSlideClaim(db, articleUrl, fingerprint, {
        articleUrl,
        fingerprint,
        memberIds,
        // Store a JSON string so document databases do not index the model's fields or addresses.
        transcriptionJson: JSON.stringify(claim.transcription),
      });
      const checkpoint = decodeCheckpoint(data);
      if (created) {
        return checkpoint;
      }
      return withSlideCompletion(db, articleUrl, fingerprint, checkpoint);
    },
    async completeSlide(articleUrl: string, fingerprint: string): Promise<void> {
      if (!db) {
        return;
      }
      await saveSlideCompletion(db, articleUrl, fingerprint, now().toISOString());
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
