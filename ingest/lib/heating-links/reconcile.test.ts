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
  const findRange = vi.fn(async (_source: string, _locality: string, after: string, through: string) => {
    return {
      snapshots: snapshots.filter(({ observedAt }) => observedAt > after && observedAt <= through),
      truncated: false,
    };
  });
  const list = vi.fn(async (): Promise<{ reports: HeatingReport[]; nextCursor: string | null }> => {
    return { reports, nextCursor: null };
  });
  const findLatestForToplo = vi.fn(async (id: string) => decisions.get(id) ?? null);
  const save = vi.fn(async (link: HeatingOutageLink) => {
    decisions.set(link.toploIncidentId, link);
    return true;
  });
  const db = {
    sourceSnapshots: { findRange },
    heatingReports: { list },
    heatingOutageLinks: { save, findLatestForToplo },
  } as unknown as OboDb;
  return { db, save, decisions, reports, snapshots, findRange, list };
}

describe("reconciling municipal heating links", () => {
  it("reports evidence without writing on a dry run and safely replays an applied batch", async () => {
    const { db, save } = testStorage();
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

  it("uses only complete municipal captures and refuses to publish a partial Toplo window", async () => {
    const { db, reports, findRange, save } = testStorage();
    reports[0] = { ...capture, payload: { memberIds: ["missing-outage"] } };
    await expect(reconcileHeatingLinks(db, { now, apply: true })).rejects.toThrow("missing or inconsistent evidence");
    reports[0] = capture;
    findRange.mockResolvedValueOnce({ snapshots: [], truncated: true });
    await expect(reconcileHeatingLinks(db, { now, apply: true })).rejects.toThrow("truncated");
    expect(save).not.toHaveBeenCalled();
  });

  it("fetches municipal cursor pages to find complete membership without treating orphan rows as contenders", async () => {
    const { db, list } = testStorage();
    const orphan = { ...outage, id: "orphan", payload: { ...outage.payload, id: "other-id" } };
    list.mockResolvedValueOnce({ reports: [capture, orphan], nextCursor: "page2" })
      .mockResolvedValueOnce({ reports: [outage], nextCursor: null });
    expect(await reconcileHeatingLinks(db, { now })).toMatchObject({ municipalOutages: 1, matched: 1 });
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "page2" }));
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
});
