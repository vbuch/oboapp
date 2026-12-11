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
const maxOutagePages = 200;
const maxCaptureMembers = 1000;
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

const outagePayload = z.object({
  id: z.string().min(1).max(512),
  start: z.string().min(1),
  location: z.string().nullish(),
  district: z.string().nullish(),
  kind: z.string().nullish(),
  addresses: z.array(z.object({ label: z.string() })).nullish(),
});

function isOutageCapture(report: HeatingReport): boolean {
  return report.itemKey === "summary";
}

async function loadMunicipalArchive(db: LinkStorage, since: string, through: string) {
  const reports = new Map<string, HeatingReport>();
  const captures: HeatingReport[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxOutagePages; pageIndex++) {
    const page = await db.heatingReports.list({
      source: municipality,
      dataset: "outages",
      limit: 100,
      cursor,
    });
    for (const report of page.reports) {
      if (report.reportDate < since) {
        return { reports, captures };
      }
      if (report.observedAt <= through) {
        if (isOutageCapture(report)) {
          captures.push(report);
        } else {
          reports.set(report.id, report);
        }
      }
    }
    if (!page.nextCursor) {
      return { reports, captures };
    }
    cursor = page.nextCursor;
  }
  throw new Error("Municipal outage history exceeds the reconciliation limit");
}

function readOutages(reports: Map<string, HeatingReport>, captures: HeatingReport[]) {
  const outages = new Map<string, MunicipalOutage>();
  const invalidOutageIds = new Set<string>();
  // Keep the latest version of each incident from an actual completed capture.
  captures.sort((left, right) => right.observedAt.localeCompare(left.observedAt) || right.id.localeCompare(left.id));
  const seen = new Set<string>();
  for (const capture of captures) {
    const ids = HeatingReportIdSchema.array().max(maxCaptureMembers).parse(capture.payload.memberIds);
    for (const id of ids) {
      const report = reports.get(id);
      if (!report || report.reportDate !== capture.reportDate || report.observedAt > capture.observedAt) {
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
  return { outages, invalidOutageIds };
}

async function loadToploArchive(db: LinkStorage, since: string, through: string) {
  const snapshots: SourceSnapshot[] = [];
  let after = Date.parse(getSofiaDayRange(since).start) - 1;
  const last = Date.parse(through);
  while (after < last) {
    const end = Math.min(last, after + 14 * dayMs);
    const window = await db.sourceSnapshots.findRange(toplo, locality, new Date(after).toISOString(), new Date(end).toISOString());
    if (window.truncated) {
      throw new Error("A Toplo history window was truncated. No link decisions were published.");
    }
    snapshots.push(...window.snapshots.filter((snapshot) => snapshot.incidents !== undefined));
    after = end;
  }
  return snapshots;
}

function collectToploIncidents(snapshots: SourceSnapshot[]) {
  const latest = new Map<string, { observedAt: string; incident: NonNullable<SourceSnapshot["incidents"]>[number] }>();
  for (const snapshot of snapshots) {
    for (const incident of snapshot.incidents ?? []) {
      const previous = latest.get(incident.id);
      if (!previous || snapshot.observedAt >= previous.observedAt) {
        latest.set(incident.id, { observedAt: snapshot.observedAt, incident });
      }
    }
  }
  return latest;
}

async function publishDecisions(
  db: LinkStorage,
  decisions: HeatingOutageLink[],
  activeOutageIds: ReadonlyMap<string, MunicipalOutage>,
) {
  let saved = 0;
  for (const decision of decisions) {
    const previous = await db.heatingOutageLinks.findLatestForToplo(decision.toploIncidentId, locality);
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
  const [municipal, snapshots] = await Promise.all([
    loadMunicipalArchive(db, since, evaluatedAt),
    loadToploArchive(db, since, evaluatedAt),
  ]);
  const incidents = collectToploIncidents(snapshots);
  const { outages, invalidOutageIds } = readOutages(municipal.reports, municipal.captures);
  const newestCapture = municipal.captures[0];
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
        if (candidateCapture && (!relatedCapture || relatedCapture.observedAt < candidateCapture.observedAt)) {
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
  const saved = options.apply ? await publishDecisions(db, decisions, outages) : 0;
  return {
    mode: options.apply ? "apply" : "dry-run",
    since,
    evaluatedAt,
    snapshots: snapshots.length,
    municipalCaptures: municipal.captures.length,
    toploIncidents: incidents.size,
    municipalOutages: outages.size,
    invalidMunicipalOutages: invalidOutageIds.size,
    matched: decisions.filter(({ status }) => status === "matched").length,
    review: decisions.filter(({ status }) => status === "review").length,
    unmatched: decisions.filter(({ status }) => status === "unmatched").length,
    saved,
    decisions,
  };
}
