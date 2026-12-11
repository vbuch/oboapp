import { describe, expect, it, vi } from "vitest";
import type { OboDb } from "@oboapp/db";
import type { HeatingOutageLink, HeatingReport, SourceIncident, SourceSnapshot } from "@oboapp/shared";
import { reconcileHeatingLinks } from "./reconcile";

const now = new Date("2026-12-11T12:00:00.000Z");
const incident: SourceIncident = {
  id: "toplo-item",
  accidentId: "accident",
  name: "Оборище",
  addresses: "ул. Черковна №75А",
  reportedStart: "2026-12-07T13:20:00.000Z",
  estimatedEnd: null,
  createdAt: null,
  type: "accident",
  status: 0,
};
const outage: HeatingReport = {
  id: "outage-version",
  source: "sofia-heating-dashboard",
  dataset: "outages",
  itemKey: "row:municipal-id",
  reportDate: "2026-12-10",
  observedAt: "2026-12-10T16:00:00.000Z",
  sourceUrl: "https://toplo.sofia.bg/data/outages.json",
  payload: {
    id: "municipal-id",
    location: "ул. Черковна 75А",
    start: "2026-12-07T13:20:00+02:00",
    kind: "outage",
    addresses: [{ label: "ул. Черковна №75А" }],
  },
};
const capture: HeatingReport = {
  ...outage,
  id: "complete-capture",
  itemKey: "summary",
  observedAt: "2026-12-10T16:01:00.000Z",
  payload: { memberIds: [outage.id] },
};

function snapshot(observedAt: string, incidents: SourceIncident[]): SourceSnapshot {
  return { sourceType: "toplo-bg", locality: "bg.sofia", count: incidents.length, observedAt, incidents };
}

function testStorage() {
  const snapshots = [snapshot("2026-12-10T17:00:00.000Z", [incident])];
  const reports = [capture, outage];
  const decisions = new Map<string, HeatingOutageLink>();
  const matchOwners = new Map<string, string>();
  const findMatchOwner = vi.fn(async (_locality: string, outageId: string) => matchOwners.get(outageId) ?? null);
  const claimMatchOwner = vi.fn(async (_locality: string, outageId: string, toploIncidentId: string) => {
    const owner = matchOwners.get(outageId) ?? toploIncidentId;
    matchOwners.set(outageId, owner);
    return owner;
  });
  const findRange = vi.fn(async (_source: string, _locality: string, after: string, through: string) => {
    return {
      snapshots: snapshots.filter(({ observedAt }) => observedAt > after && observedAt <= through),
      truncated: false,
    };
  });
  const findMunicipalOutageCaptures = vi.fn(async (since: string, through: string) => {
    return {
      captures: reports.filter(({ itemKey, observedAt }) => {
        return itemKey === "summary" && observedAt >= since && observedAt <= through;
      }),
      truncated: false,
    };
  });
  const findByIds = vi.fn(async (ids: readonly string[]) => {
    return reports.filter(({ id }) => ids.includes(id));
  });
  const findLatestForToplo = vi.fn(async (id: string) => decisions.get(id) ?? null);
  const save = vi.fn(async (link: HeatingOutageLink) => {
    decisions.set(link.toploIncidentId, link);
    return true;
  });
  const db = {
    sourceSnapshots: { findRange },
    heatingReports: { findMunicipalOutageCaptures, findByIds },
    heatingOutageLinks: { save, findLatestForToplo, findMatchOwner, claimMatchOwner },
  } as unknown as OboDb;
  return { db, save, decisions, reports, snapshots, findRange, findMunicipalOutageCaptures, findByIds, claimMatchOwner };
}

describe("reconciling municipal heating links", () => {
  it("reports evidence without writing on a dry run and safely replays an applied batch", async () => {
    const { db, save, claimMatchOwner } = testStorage();
    const report = await reconcileHeatingLinks(db, { now });
    expect(report).toMatchObject({
      mode: "dry-run", matched: 1, saved: 0, toploIncidents: 1, municipalOutages: 1,
      decisions: [{
        status: "matched",
        startAt: "2026-12-07T11:20:00.000Z",
        toploIncidentId: incident.id,
        toploObservedAt: "2026-12-10T17:00:00.000Z",
        municipalCaptureId: capture.id,
        municipalObservedAt: capture.observedAt,
        evaluatedAt: now.toISOString(),
        candidates: [{ outageId: "municipal-id", outageReportId: outage.id }],
      }],
    });
    expect(save).not.toHaveBeenCalled();
    expect(claimMatchOwner).not.toHaveBeenCalled();
    expect(await reconcileHeatingLinks(db, { now, apply: true })).toMatchObject({ saved: 1 });
    expect(await reconcileHeatingLinks(db, { now, apply: true })).toMatchObject({ saved: 0 });
    expect(save).toHaveBeenCalledOnce();
  });

  it("revises a former one-to-one match when another incident arrives later", async () => {
    const { db, snapshots, decisions } = testStorage();
    await reconcileHeatingLinks(db, { now, apply: true });
    snapshots.push(snapshot("2026-12-11T13:00:00.000Z", [{ ...incident, id: "late-item" }]));
    const result = await reconcileHeatingLinks(db, { now: new Date("2026-12-11T14:00:00.000Z"), apply: true });
    expect(result).toMatchObject({ matched: 0, review: 2, saved: 2 });
    expect(decisions.get(incident.id)?.status).toBe("review");
    expect(decisions.get("late-item")?.status).toBe("review");
  });

  it("keeps a second owner in review when the previous match falls outside the scan window", async () => {
    const { db, reports, snapshots, decisions } = testStorage();
    await reconcileHeatingLinks(db, { now, apply: true });

    reports[0] = { ...capture, observedAt: "2026-12-11T10:01:00.000Z" };
    const lateIncident = { ...incident, id: "narrow-window-contender" };
    snapshots.push(snapshot("2026-12-11T11:00:00.000Z", [lateIncident]));
    const options = { now, days: 1 };
    expect(await reconcileHeatingLinks(db, options)).toMatchObject({ matched: 0, review: 1, saved: 0 });
    expect(await reconcileHeatingLinks(db, { ...options, apply: true }))
      .toMatchObject({ matched: 0, review: 1, saved: 1 });
    expect(decisions.get(lateIncident.id)?.status).toBe("review");
  });

  it("reports the applied review when a concurrent run gets the reservation first", async () => {
    const { db, claimMatchOwner, decisions } = testStorage();
    claimMatchOwner.mockResolvedValueOnce("concurrent-contender");
    const result = await reconcileHeatingLinks(db, { now, apply: true });
    expect(result).toMatchObject({ matched: 0, review: 1, saved: 1 });
    expect(decisions.get(incident.id)?.status).toBe("review");
  });

  it("keeps historical ambiguity when one contender falls outside a later scan window", async () => {
    const { db, save, decisions, snapshots, reports } = testStorage();
    snapshots.push(snapshot("2026-12-10T18:00:00.000Z", [{ ...incident, id: "older-contender" }, incident]));
    await reconcileHeatingLinks(db, { now, apply: true });
    expect(decisions.get(incident.id)?.status).toBe("review");
    snapshots.push(snapshot("2026-12-11T13:00:00.000Z", [incident]));
    const later = { now: new Date("2026-12-11T14:00:00.000Z"), days: 1 };
    // The municipal capture is still in range, but the other Toplo capture aged out.
    reports[0] = { ...capture, observedAt: "2026-12-11T10:01:00.000Z" };
    expect(await reconcileHeatingLinks(db, later))
      .toMatchObject({ matched: 0, review: 1, heldForReview: 1 });
    expect(await reconcileHeatingLinks(db, { ...later, apply: true }))
      .toMatchObject({ matched: 0, review: 1, heldForReview: 1, saved: 0 });
    expect(save).toHaveBeenCalledTimes(2);
    expect(decisions.get(incident.id)?.status).toBe("review");
  });

  it("replays the exact prior decision to repair its mirror without adding history", async () => {
    const { db, save, decisions } = testStorage();
    await reconcileHeatingLinks(db, { now, apply: true });
    const previous = decisions.get(incident.id);
    const client = { createImmutableOnBoth: vi.fn() } as unknown as OboDb["client"];
    const later = new Date("2026-12-11T13:00:00.000Z");
    const report = await reconcileHeatingLinks({ ...db, client }, { now: later, apply: true });
    expect(report.saved).toBe(0);
    expect(save).toHaveBeenLastCalledWith(previous);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("uses only complete municipal captures and refuses to publish a partial history", async () => {
    const { db, reports, findRange, findMunicipalOutageCaptures, save } = testStorage();
    reports[0] = { ...capture, payload: { memberIds: ["missing-outage"] } };
    await expect(reconcileHeatingLinks(db, { now, apply: true })).rejects.toThrow("missing or inconsistent evidence");
    reports[0] = capture;
    findMunicipalOutageCaptures.mockResolvedValueOnce({ captures: [capture], truncated: true });
    await expect(reconcileHeatingLinks(db, { now, apply: true })).rejects.toThrow("reconciliation limit");
    findRange.mockResolvedValue({ snapshots: [], truncated: true });
    await expect(reconcileHeatingLinks(db, { now, apply: true, days: 1 })).rejects.toThrow("truncated");
    expect(save).not.toHaveBeenCalled();
  });

  it("reads every Toplo capture at the 32-per-day cadence and subdivides a truncated slice", async () => {
    const { db, snapshots, findRange } = testStorage();
    const busyHistory = Array.from({ length: 14 * 32 }, (_, index) => {
      const observedAt = new Date(Date.UTC(2026, 10, 28 + Math.floor(index / 32), 5, (index % 32) * 30)).toISOString();
      return snapshot(observedAt, [incident]);
    });
    snapshots.splice(0, 1, ...busyHistory);
    findRange.mockImplementation(async (_source, _locality, after, through) => {
      const inRange = snapshots.filter(({ observedAt }) => observedAt > after && observedAt <= through);
      return { snapshots: inRange.slice(0, 128), truncated: inRange.length > 128 };
    });
    expect(await reconcileHeatingLinks(db, { now: new Date("2026-12-11T21:30:00.000Z"), days: 14 }))
      .toMatchObject({ snapshots: 448, matched: 1 });
    expect(findRange.mock.calls.length).toBeGreaterThan(2);
  });

  it("uses a capture by observation time even when its report date and member observations are older", async () => {
    const { db, reports, snapshots, findMunicipalOutageCaptures, findByIds } = testStorage();
    const orphan = { ...outage, id: "orphan", payload: { ...outage.payload, id: "other-id" } };
    reports[0] = { ...capture, observedAt: "2026-12-11T10:01:00.000Z" };
    reports.push(orphan);
    snapshots.push(snapshot("2026-12-11T11:00:00.000Z", [incident]));
    expect(await reconcileHeatingLinks(db, { now, days: 1 })).toMatchObject({ municipalOutages: 1, matched: 1 });
    expect(findMunicipalOutageCaptures).toHaveBeenCalledWith("2026-12-10T22:00:00.000Z", now.toISOString());
    expect(findByIds).toHaveBeenCalledWith([outage.id]);
  });

  it("does not revoke a historical match when its municipal outage is outside the evaluation", async () => {
    const { db, reports, decisions, snapshots, save } = testStorage();
    await reconcileHeatingLinks(db, { now, apply: true });
    const observedAt = "2026-12-11T16:00:00.000Z";
    reports.splice(0, 2, { ...capture, id: "empty", reportDate: "2026-12-11", observedAt, payload: { memberIds: [] } });
    snapshots.push(snapshot(observedAt, [incident]));
    await reconcileHeatingLinks(db, { now: new Date("2026-12-11T18:00:00.000Z"), days: 1, apply: true });
    expect(save).toHaveBeenCalledOnce();
    expect(decisions.get(incident.id)?.status).toBe("matched");
  });

  it("uses the newer municipal reading when an earlier download finishes last", async () => {
    const { db, reports } = testStorage();
    const stale = {
      ...outage,
      id: "stale-outage",
      observedAt: "2026-12-10T18:00:00.000Z",
      payload: { ...outage.payload, location: "ул. Друг адрес №1", addresses: [] },
    };
    reports[0] = {
      ...capture,
      observedAt: "2026-12-10T17:10:00.000Z",
      payload: { ...capture.payload, sourceReadAt: "2026-12-10T17:05:00.000Z" },
    };
    reports.push(stale, {
      ...capture,
      id: "stale-capture",
      observedAt: "2026-12-10T18:05:00.000Z",
      payload: { memberIds: [stale.id], sourceReadAt: "2026-12-10T16:05:00.000Z" },
    });
    expect(await reconcileHeatingLinks(db, { now })).toMatchObject({
      matched: 1,
      decisions: [{ municipalCaptureId: capture.id }],
    });
  });
});
