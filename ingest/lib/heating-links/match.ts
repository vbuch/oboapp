import { readNumberedAddresses, readWorksite, type NumberedAddress, type WorksiteReading } from "./addresses";
import { municipalStartInstant, toploStartInstant } from "./start";

export interface ToploMatchIncident {
  id: string;
  name: string;
  addresses: string;
  reportedStart: string | null;
  type?: string;
}

export interface MunicipalMatchOutage {
  outageId: string;
  reportId: string;
  start: string;
  worksite: string;
  affectedAddresses: readonly string[];
  /** Publisher neighborhood context for block addresses without an explicit area. */
  context?: string;
  kind?: string;
}

export interface HeatingLinkCandidate {
  outageId: string;
  outageReportId: string;
  matchedAddresses: string[];
}

export interface HeatingLinkDecision {
  toploIncidentId: string;
  status: "matched" | "review" | "unmatched";
  startAt: string | null;
  candidates: HeatingLinkCandidate[];
}

interface PreparedOutage {
  outage: MunicipalMatchOutage;
  worksite: WorksiteReading;
  locations: Set<string>;
}

interface PreparedIncident {
  start: number | null;
  addresses: NumberedAddress[];
  type: string | undefined;
}

interface CandidateEvidence {
  candidate: HeatingLinkCandidate;
  worksiteConfirmed: boolean;
}

function compareIds(first: string, second: string): number {
  if (first === second) {
    return 0;
  }
  return first < second ? -1 : 1;
}

function prepareOutages(outages: readonly MunicipalMatchOutage[]): Map<number, PreparedOutage[]> {
  const grouped = new Map<number, PreparedOutage[]>();
  for (const outage of outages) {
    const start = municipalStartInstant(outage.start);
    if (start === null) {
      continue;
    }
    const worksite = readWorksite(outage.worksite, outage.affectedAddresses, outage.context);
    const addresses = outage.affectedAddresses.flatMap((address) => readNumberedAddresses(address, outage.context));
    const locations = new Set([...worksite.addresses, ...addresses].map((address) => address.key));
    const atStart = grouped.get(start) ?? [];
    atStart.push({ outage, worksite, locations });
    grouped.set(start, atStart);
  }
  return grouped;
}

function prepareIncidents(incidents: readonly ToploMatchIncident[]): Map<string, PreparedIncident[]> {
  const grouped = new Map<string, Map<string, PreparedIncident>>();
  for (const incident of incidents) {
    const addresses = readNumberedAddresses(incident.addresses, incident.name);
    const start = toploStartInstant(incident.reportedStart);
    const prepared = { start, addresses, type: incident.type };
    const alternatives = grouped.get(incident.id) ?? new Map<string, PreparedIncident>();
    const identity = JSON.stringify([start, incident.type, addresses.map((address) => JSON.stringify(address)).sort()]);
    alternatives.set(identity, prepared);
    grouped.set(incident.id, alternatives);
  }
  return new Map([...grouped].map(([id, alternatives]) => [id, [...alternatives.values()]]));
}

function entrancesConfirmed(worksite: NumberedAddress, reported: NumberedAddress): boolean {
  if (worksite.entrances === null || reported.entrances === null) {
    return false;
  }
  const { entrances } = reported;
  if (worksite.entrances.length === 0) {
    return entrances.length === 0;
  }
  return worksite.entrances.every((entrance) => entrances.includes(entrance));
}

function canConfirmKind(kind: string | undefined, type: string | undefined): boolean {
  if (type === undefined) {
    return true;
  }
  if (kind === "outage") {
    return type === "accident";
  }
  if (kind === "planned") {
    return type === "repair";
  }
  return type === "accident" || type === "repair";
}

function compareIncident(incident: PreparedIncident, municipal: PreparedOutage): CandidateEvidence | null {
  const matchedAddresses = [...new Set(incident.addresses.map((address) => address.key))]
    .filter((key) => municipal.locations.has(key)).sort();
  if (matchedAddresses.length === 0) {
    return null;
  }
  const { outage } = municipal;
  const worksiteConfirmed = municipal.worksite.complete
    && canConfirmKind(outage.kind, incident.type)
    && municipal.worksite.addresses.every((worksite) => incident.addresses.some((reported) => {
      return reported.key === worksite.key && entrancesConfirmed(worksite, reported);
    }));
  return {
    candidate: { outageId: outage.outageId, outageReportId: outage.reportId, matchedAddresses },
    worksiteConfirmed,
  };
}

function getEvidence(
  alternatives: readonly PreparedIncident[],
  municipal: ReadonlyMap<number, readonly PreparedOutage[]>,
): CandidateEvidence[] {
  const evidence = new Map<string, CandidateEvidence>();
  for (const alternative of alternatives) {
    const outages = alternative.start === null ? [] : municipal.get(alternative.start) ?? [];
    for (const outage of outages) {
      const current = compareIncident(alternative, outage);
      if (!current) {
        continue;
      }
      const { candidate } = current;
      const key = JSON.stringify([candidate.outageId, candidate.outageReportId]);
      const previous = evidence.get(key);
      if (previous) {
        candidate.matchedAddresses = [...new Set([...previous.candidate.matchedAddresses, ...candidate.matchedAddresses])].sort();
        current.worksiteConfirmed &&= previous.worksiteConfirmed;
      }
      evidence.set(key, current);
    }
  }
  return [...evidence.values()].sort((first, second) => {
    return compareIds(first.candidate.outageId, second.candidate.outageId)
      || compareIds(first.candidate.outageReportId, second.candidate.outageReportId);
  });
}

/** Match only exact publisher starts. Any building-level overlap is a
 * candidate, including overlaps too imprecise to confirm a worksite.
 */
export function matchHeatingOutages(
  incidents: readonly ToploMatchIncident[],
  outages: readonly MunicipalMatchOutage[],
): HeatingLinkDecision[] {
  const municipal = prepareOutages(outages);
  const prepared = prepareIncidents(incidents);
  const evidence = new Map<string, CandidateEvidence[]>();
  const reverse = new Map<string, Set<string>>();

  for (const [id, alternatives] of prepared) {
    const candidates = getEvidence(alternatives, municipal);
    evidence.set(id, candidates);
    for (const { candidate } of candidates) {
      const competing = reverse.get(candidate.outageId) ?? new Set<string>();
      competing.add(id);
      reverse.set(candidate.outageId, competing);
    }
  }

  return [...prepared].map(([id, alternatives]) => {
    const starts = new Set(alternatives.map((alternative) => alternative.start));
    const start = [...starts][0];
    const candidates = evidence.get(id) ?? [];
    const first = candidates[0];
    let status: HeatingLinkDecision["status"] = "unmatched";
    if (first) {
      const confirmed = alternatives.length === 1 && candidates.length === 1
        && first.worksiteConfirmed && reverse.get(first.candidate.outageId)?.size === 1;
      status = confirmed ? "matched" : "review";
    }
    return {
      toploIncidentId: id,
      status,
      startAt: starts.size === 1 && start !== null ? new Date(start).toISOString() : null,
      candidates: candidates.map((row) => row.candidate),
    };
  });
}
