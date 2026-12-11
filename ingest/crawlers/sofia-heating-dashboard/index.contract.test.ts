import { describe, expect, it, vi } from "vitest";
import { heatingReportId, type HeatingReportInput } from "../../lib/heating-reports";
import { collectDashboard } from "./index";
import { dashboardFeeds, dashboardUrl, parseDashboardFeed, type DashboardFeed } from "./feeds";

const sourceDate = "2026-12-07";
const earlier = "2026-12-03";
const samples = {
  outages: {
    source: "dispatch.xlsx", asOf: "2026-12-10T16:50:00+02:00", declaredTotal: 132, stages: ["Изкопни дейности"],
    events: [{ id: "main", stations: 4, forecast: "2026-12-12", restored: null, zonePrecision: "street", zone: { type: "Polygon", coordinates: [[[23.3, 42.6]]] } }],
  },
  teams: { date: "2026-12-11", source: "teams.xlsx", items: [{ n: 1, equipment: "1 багер", outageId: "main" }] },
  schools: { asOf: sourceDate, updated: sourceDate, sources: ["schools.xlsx"], totals: { none: 10 }, items: [{ id: "СУ-39", statusDate: earlier, history: [{ date: earlier, status: "none" }] }] },
  zones: { asOf: sourceDate, registerStations: 18362, zones: [{ id: "none-1", precision: "corners", missing: ["улица"], stations: 152 }] },
  bulletin: {
    asOf: "2026-12-09", status: [{ date: earlier, without: 698, pressure: 491 }],
    repaired: [{ date: earlier, reported: "2026-12-04", addresses: ["бл. 4"] }],
    restoredPlanned: [{ date: earlier, addresses: ["ул. Гора"] }],
  },
};

function envelope(id: DashboardFeed) {
  return { id, fetchedAt: "2026-12-11T12:00:00Z", items: samples[id] };
}

async function fetchFeed(url: RequestInfo | URL): Promise<Response> {
  const feed = dashboardFeeds.find((name) => dashboardUrl(name) === url);
  return Response.json(feed ? envelope(feed) : null);
}

describe("municipal heating dashboard", () => {
  it("reads each feed with separate timestamps, units, nested geometry and original provenance", async () => {
    const save = vi.fn();
    const fetcher = vi.fn(fetchFeed);
    await collectDashboard({ save }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(5);
    const reports = save.mock.calls.map(([record]) => record);
    expect(reports).toHaveLength(12);
    expect(reports.every((r) => r.source === "sofia-heating-dashboard" && !r.message)).toBe(true);
    expect(reports).toContainEqual(expect.objectContaining({
      dataset: "outages", itemKey: "row:main", reportDate: "2026-12-10", sourceUrl: dashboardUrl("outages"),
      payload: { asOf: samples.outages.asOf, ...samples.outages.events[0] },
    }));
    expect(reports).toContainEqual(expect.objectContaining({
      dataset: "schools", reportDate: sourceDate, payload: expect.objectContaining({ history: samples.schools.items[0].history }),
    }));
    expect(reports).toContainEqual(expect.objectContaining({
      dataset: "station-series", reportDate: earlier, payload: { kind: "repaired", ...samples.bulletin.repaired[0] },
    }));
  });

  it("ignores the HTTP generator timestamp and retains stable identities for corrections", () => {
    const original = parseDashboardFeed("zones", envelope("zones"));
    const next = parseDashboardFeed("zones", { ...envelope("zones"), fetchedAt: "2027-01-01" });
    expect(next).toEqual(original);
    const corrected = parseDashboardFeed("zones", {
      ...envelope("zones"),
      items: { ...samples.zones, zones: [{ ...samples.zones.zones[0], stations: 150 }] },
    });
    expect(corrected[0].itemKey).toBe(original[0].itemKey);
    expect(corrected[0].payload).not.toEqual(original[0].payload);
    expect(corrected[1].payload).not.toEqual(original[1].payload);
  });

  it("accepts a verified empty feed and rejects missing rows, dates and duplicate identities", () => {
    const parse = (items: unknown) => parseDashboardFeed("teams", { id: "teams", items });
    expect(parse({ ...samples.teams, items: [] })).toMatchObject([
      { itemKey: "summary", capture: true, payload: { memberIds: [] } },
    ]);
    expect(() => parse({ date: sourceDate })).toThrow();
    expect(() => parse({ items: [] })).toThrow("Missing municipal report date");
    expect(() => parse({ ...samples.teams, items: [{ n: 1 }, { n: 1 }] })).toThrow("Duplicate");
    expect(() => parseDashboardFeed("teams", envelope("outages"))).toThrow("Expected municipal teams");
  });

  it("publishes ordered immutable memberships when a same-day list shrinks", () => {
    const rows = [{ n: 2, work: "Ремонт" }, { n: 1, work: "Ремонт" }];
    const reading = (items: typeof rows) => parseDashboardFeed("teams", {
      ...envelope("teams"),
      attribution: "Столична община",
      items: { ...samples.teams, items },
    });
    const full = reading(rows);
    const reduced = reading(rows.slice(1));
    expect(reduced[0]).toEqual(full[1]);
    expect(full[2]).toMatchObject({
      itemKey: "summary", capture: true, reportDate: "2026-12-11",
      payload: {
        metadata: { source: "teams.xlsx", date: "2026-12-11" },
        envelopeMetadata: { attribution: "Столична община" },
        memberIds: [heatingReportId(full[0]), heatingReportId(full[1])],
      },
    });
    expect(reduced[1].payload.memberIds).toEqual([heatingReportId(full[1])]);
  });

  it("writes no completion for a feed whose row save failed", async () => {
    const save = vi.fn(async (record) => {
      if (record.dataset === "teams" && record.itemKey === "row:1") {
        throw new Error("Write failed");
      }
    });
    await expect(collectDashboard({ save }, fetchFeed)).rejects.toThrow("collection incomplete");
    const manifests = save.mock.calls.filter(([record]) => record.capture).map(([record]) => record.dataset);
    expect(manifests).toEqual(["station-series", "outages", "zones", "schools"]);
  });

  it("keeps feed read order when an older response finishes saving last", async () => {
    const oldReadAt = "2026-12-11T09:00:00.000Z";
    const newReadAt = "2026-12-11T09:01:00.000Z";
    const oldTeamStarted = Promise.withResolvers<void>();
    const finishOldTeam = Promise.withResolvers<void>();
    const published: HeatingReportInput[] = [];
    const save = async (record: HeatingReportInput) => {
      if (record.dataset === "teams" && record.payload.equipment === "1 багер") {
        oldTeamStarted.resolve();
        await finishOldTeam.promise;
      }
      if (record.dataset === "teams" && record.capture) {
        published.push(record);
      }
    };
    const fetchCorrection = async (url: RequestInfo | URL) => {
      if (url === dashboardUrl("teams")) {
        const items = [{ ...samples.teams.items[0], equipment: "2 багера" }];
        return Response.json({ ...envelope("teams"), items: { ...samples.teams, items } });
      }
      return fetchFeed(url);
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(oldReadAt));
    const oldRun = collectDashboard({ save }, fetchFeed);
    try {
      await oldTeamStarted.promise;
      vi.setSystemTime(new Date(newReadAt));
      await collectDashboard({ save }, fetchCorrection);
    } finally {
      finishOldTeam.resolve();
      try {
        await oldRun;
      } finally {
        vi.useRealTimers();
      }
    }

    expect(published.map((record) => record.payload.sourceReadAt)).toEqual([newReadAt, oldReadAt]);
  });

  it("preserves successful feeds and reports failures for retry", async () => {
    const save = vi.fn();
    const fetcher = async (url: RequestInfo | URL) => {
      const feed = dashboardFeeds.find((name) => dashboardUrl(name) === url);
      if (!feed || feed === "outages") {
        return new Response("", { status: 503 });
      }
      return Response.json(envelope(feed));
    };
    await expect(collectDashboard({ save }, fetcher)).rejects.toThrow("collection incomplete");
    expect(save.mock.calls.some(([record]) => record.dataset === "schools")).toBe(true);
  });

  it("reconciles completed outages even when an independent feed failed", async () => {
    const save = vi.fn();
    const reconcile = vi.fn(async () => {
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ dataset: "outages", capture: true }));
    });
    const fetcher = async (url: RequestInfo | URL) => {
      return url === dashboardUrl("schools") ? new Response("", { status: 503 }) : fetchFeed(url);
    };
    await expect(collectDashboard({ save }, fetcher, reconcile)).rejects.toThrow("collection incomplete");
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("does not reconcile when the outage capture could not be completed", async () => {
    const save = vi.fn(async (record) => {
      if (record.dataset === "outages" && record.capture) {
        throw new Error("Cannot write the outage manifest");
      }
    });
    const reconcile = vi.fn();
    await expect(collectDashboard({ save }, fetchFeed, reconcile)).rejects.toThrow("collection incomplete");
    expect(reconcile).not.toHaveBeenCalled();
  });
});
