import type { OboDb } from "@oboapp/db";
import {
  getSofiaDateKey,
  getSofiaDayRange,
  HeatingOutageLinkSchema,
  HeatingReportIdSchema,
  shiftCalendarDate,
  z,
  type HeatingOutageLink,
  type HeatingReport,
  type SourceSnapshot,
} from "@oboapp/shared";
import { matchHeatingOutages, type MunicipalMatchOutage } from "./match";
import { municipalStartInstant } from "./start";

const locality = "bg.sofia";
const municipality = "sofia-heating-dashboard";
const toplo = "toplo-bg";
const ruleVersion = 1;
const dayMs = 24 * 60 * 60 * 1000;
const initialToploWindowMs = 7 * dayMs;
const maxCaptureMembers = 1000;
const maxOutageMembers = 20_000;
export const defaultHeatingLinkDays = 90;

type LinkStorage = Pick<OboDb, "sourceSnapshots" | "heatingReports" | "heatingOutageLinks">
  & Partial<Pick<OboDb, "client">>;

interface ReconcileOptions {
  days?: number;
  now?: Date;
  apply?: boolean;
}

interface MunicipalOutage {
  match: MunicipalMatchOutage;
  capture: HeatingReport;
}

interface ToploObservation {
  observedAt: string;
  incident: NonNullable<SourceSnapshot["incidents"]>[number];
}

interface PlannedDecision {
  decision: HeatingOutageLink;
  previous: HeatingOutageLink | null;
  heldForReview: boolean;
}

const outagePayload = z.object({
  id: z.string().min(1).max(512),
  start: z.string().min(1),
  location: z.string().nullish(),
  district: z.string().nullish(),
  kind: z.string().nullish(),
  addresses: z.array(z.object({ label: z.string() })).nullish(),
});

function sourceReadTime(report: HeatingReport): number {
  const { sourceReadAt } = report.payload;
  const publishedAt = Date.parse(report.observedAt);
  if (sourceReadAt === undefined) {
    return publishedAt;
  }
  const readAt = Date.parse(z.iso.datetime().parse(sourceReadAt));
  if (readAt > publishedAt) {
    throw new Error("A municipal outage capture was read after publication");
  }
  return readAt;
}

async function loadMunicipalArchive(db: LinkStorage, since: string, through: string) {
  const { captures, truncated } = await db.heatingReports.findMunicipalOutageCaptures(getSofiaDayRange(since).start, through);
  if (truncated) {
    throw new Error("Municipal outage history exceeds the reconciliation limit");
  }
  const memberIds = new Set<string>();
  const memberLists = new Map<string, string[]>();
  for (const capture of captures) {
    const ids = HeatingReportIdSchema.array().max(maxCaptureMembers).parse(capture.payload.memberIds);
    for (const id of ids) {
      memberIds.add(id);
    }
    if (memberIds.size > maxOutageMembers) {
      throw new Error("Municipal outage members exceed the reconciliation limit");
    }
    memberLists.set(capture.id, ids);
  }
  const reports = new Map((await db.heatingReports.findByIds([...memberIds])).map((report) => [report.id, report]));
  return { reports, captures, memberLists };
}

function readOutages(
  reports: ReadonlyMap<string, HeatingReport>,
  captures: HeatingReport[],
  memberLists: ReadonlyMap<string, string[]>,
) {
  const outages = new Map<string, MunicipalOutage>();
  const invalidOutageIds = new Set<string>();
  // Overlapping crawls may finish writing in a different order than they read the feed.
  const ordered = captures.map((capture) => ({ capture, readAt: sourceReadTime(capture) }))
    .sort((left, right) => right.readAt - left.readAt
      || right.capture.observedAt.localeCompare(left.capture.observedAt)
      || right.capture.id.localeCompare(left.capture.id));
  const seen = new Set<string>();
  for (const { capture } of ordered) {
    for (const id of memberLists.get(capture.id) ?? []) {
      const report = reports.get(id);
      if (!report || report.source !== municipality || report.dataset !== "outages" || report.itemKey === "summary"
        || report.reportDate !== capture.reportDate || report.observedAt > capture.observedAt) {
        throw new Error("A municipal outage capture references missing or inconsistent evidence");
      }
      const rawId = report.payload.id;
      if (typeof rawId !== "string" || !rawId) {
        throw new Error("A municipal outage record has no publisher ID");
      }
      if (seen.has(rawId)) {
        continue;
      }
      seen.add(rawId);
      const parsed = outagePayload.safeParse(report.payload);
      if (!parsed.success) {
        invalidOutageIds.add(rawId);
        continue;
      }
      const value = parsed.data;
      const affectedAddresses = value.addresses?.map(({ label }) => label) ?? [];
      if (municipalStartInstant(value.start) === null
        || (!value.location?.trim() && !affectedAddresses.some((address) => address.trim()))) {
        invalidOutageIds.add(rawId);
        continue;
      }
      outages.set(rawId, {
        capture,
        match: {
          outageId: rawId,
          reportId: report.id,
          start: value.start,
          worksite: value.location ?? "",
          context: value.district ?? undefined,
          kind: value.kind ?? undefined,
          affectedAddresses,
        },
      });
    }
  }
  return { outages, invalidOutageIds, newestCapture: ordered[0]?.capture };
}

async function loadToploArchive(db: LinkStorage, since: string, through: string) {
  let snapshotCount = 0;
  const incidents = new Map<string, ToploObservation>();
  async function loadWindow(after: number, end: number): Promise<void> {
    const window = await db.sourceSnapshots.findRange(toplo, locality, new Date(after).toISOString(), new Date(end).toISOString());
    if (!window.truncated) {
      for (const snapshot of window.snapshots) {
        if (!snapshot.incidents) {
          continue;
        }
        snapshotCount++;
        for (const incident of snapshot.incidents) {
          const previous = incidents.get(incident.id);
          if (!previous || snapshot.observedAt >= previous.observedAt) {
            incidents.set(incident.id, { observedAt: snapshot.observedAt, incident });
          }
        }
      }
      return;
    }
    if (end - after <= 1) {
      throw new Error("A Toplo history window was truncated. No link decisions were published.");
    }
    // Both ranges preserve the repository's (after, through] bounds.
    const middle = after + Math.floor((end - after) / 2);
    await loadWindow(after, middle);
    await loadWindow(middle, end);
  }

  let after = Date.parse(getSofiaDayRange(since).start) - 1;
  const last = Date.parse(through);
  while (after < last) {
    const end = Math.min(last, after + initialToploWindowMs);
    await loadWindow(after, end);
    after = end;
  }
  return { incidents, snapshotCount };
}

async function planDecisions(db: LinkStorage, decisions: HeatingOutageLink[]): Promise<PlannedDecision[]> {
  const planned: PlannedDecision[] = [];
  for (let offset = 0; offset < decisions.length; offset += 20) {
    const batch = await Promise.all(decisions.slice(offset, offset + 20).map(async (candidate) => {
      const { toploIncidentId, status } = candidate;
      const [previous, owner] = await Promise.all([
        db.heatingOutageLinks.findLatestForToplo(toploIncidentId, locality),
        status === "matched"
          ? db.heatingOutageLinks.findMatchOwner(locality, candidate.candidates[0].outageId)
          : null,
      ]);
      const decision = owner && owner !== toploIncidentId ? { ...candidate, status: "review" as const } : candidate;
      if (previous?.status === "review" && decision.status !== "review") {
        // A narrower batch can stop seeing contenders. Keep historical ambiguity for review.
        return { decision: previous, previous, heldForReview: true };
      }
      return { decision, previous, heldForReview: false };
    }));
    planned.push(...batch);
  }
  return planned;
}

async function publishDecisions(
  db: LinkStorage,
  planned: PlannedDecision[],
  activeOutageIds: ReadonlyMap<string, MunicipalOutage>,
) {
  let saved = 0;
  for (const entry of planned) {
    const { previous } = entry;
    if (entry.decision.status === "matched") {
      const { toploIncidentId, candidates } = entry.decision;
      const owner = await db.heatingOutageLinks.claimMatchOwner(locality, candidates[0].outageId, toploIncidentId);
      if (owner !== toploIncidentId) {
        entry.decision = { ...entry.decision, status: "review" };
      }
    }
    const { decision } = entry;
    if (previous && ((previous.ruleVersion === decision.ruleVersion && previous.status === decision.status
      && previous.startAt === decision.startAt && JSON.stringify(previous.candidates) === JSON.stringify(decision.candidates))
      || (previous.status === "unmatched" && decision.status === "unmatched"))) {
      if (db.client?.createImmutableOnBoth) {
        await db.heatingOutageLinks.save(previous);
      }
      continue;
    }
    // History falling outside this run's window or incomplete input cannot revoke a known relation.
    if (decision.status === "unmatched" && (!decision.startAt || !previous
      || previous.candidates.some(({ outageId }) => !activeOutageIds.has(outageId)))) {
      continue;
    }
    if (await db.heatingOutageLinks.save(decision)) {
      saved++;
    }
  }
  return saved;
}

export async function reconcileHeatingLinks(db: LinkStorage, options: ReconcileOptions = {}) {
  const days = options.days ?? defaultHeatingLinkDays;
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error("Heating link history must cover 1 to 365 Sofia calendar days");
  }
  const now = options.now ?? new Date();
  const evaluatedAt = now.toISOString();
  const since = shiftCalendarDate(getSofiaDateKey(now), 1 - days);
  const [municipal, { incidents, snapshotCount }] = await Promise.all([
    loadMunicipalArchive(db, since, evaluatedAt),
    loadToploArchive(db, since, evaluatedAt),
  ]);
  const { outages, invalidOutageIds, newestCapture } = readOutages(municipal.reports, municipal.captures, municipal.memberLists);
  const decisions: HeatingOutageLink[] = [];
  if (newestCapture) {
    const matches = matchHeatingOutages(
      [...incidents.values()].map(({ incident }) => incident),
      [...outages.values()].map(({ match }) => match),
    );
    for (const match of matches) {
      const incident = incidents.get(match.toploIncidentId);
      if (!incident) {
        throw new Error("A heating link lacks its Toplo incident");
      }
      let relatedCapture: HeatingReport | undefined;
      for (const { outageId } of match.candidates) {
        const candidateCapture = outages.get(outageId)?.capture;
        if (candidateCapture && (!relatedCapture || sourceReadTime(relatedCapture) < sourceReadTime(candidateCapture))) {
          relatedCapture = candidateCapture;
        }
      }
      const capture = relatedCapture ?? newestCapture;
      decisions.push(HeatingOutageLinkSchema.parse({
        ...match,
        locality,
        toploObservedAt: incident.observedAt,
        municipalCaptureId: capture.id,
        municipalObservedAt: capture.observedAt,
        ruleVersion,
        evaluatedAt,
      }));
    }
  }
  const planned = await planDecisions(db, decisions);
  const saved = options.apply ? await publishDecisions(db, planned, outages) : 0;
  const current = planned.map(({ decision }) => decision);
  return {
    mode: options.apply ? "apply" : "dry-run",
    since,
    evaluatedAt,
    snapshots: snapshotCount,
    municipalCaptures: municipal.captures.length,
    toploIncidents: incidents.size,
    municipalOutages: outages.size,
    invalidMunicipalOutages: invalidOutageIds.size,
    matched: current.filter(({ status }) => status === "matched").length,
    review: current.filter(({ status }) => status === "review").length,
    unmatched: current.filter(({ status }) => status === "unmatched").length,
    heldForReview: planned.filter(({ heldForReview }) => heldForReview).length,
    saved,
    decisions: current,
  };
}
