import { describe, expect, it, vi } from "vitest";
import type { HeatingReport } from "@oboapp/shared";
import { DualWriteAdapter } from "../dual-write";
import type { DbBackend, DbClient, FindManyOptions } from "../types";
import { HeatingReportsRepository } from "./heating-reports";

const slide: HeatingReport = {
  source: "toplo-bg-news",
  dataset: "slides",
  id: "slide-a",
  itemKey: "station-status",
  observedAt: "2026-12-10T18:00:00.000Z",
  reportDate: "2026-12-10",
  sourceUrl: "https://toplo.bg/ref_1012",
  payload: { count: null },
};
const outage: HeatingReport = {
  ...slide,
  source: "sofia-heating-dashboard",
  dataset: "outages",
  id: "outage",
  sourceUrl: "https://www.sofia.bg/",
};

function setup() {
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    createOne: vi.fn(async (_collection: string, value: Record<string, unknown>, id: string) => {
      if (rows.has(id)) {
        throw Object.assign(new Error("Already exists"), { code: 6 });
      }
      rows.set(id, value);
      return id;
    }),
    findOne: vi.fn(async (_collection: string, id: string) => {
      const row = rows.get(id);
      return row ? { ...row, _id: id } : null;
    }),
    findMany: vi.fn(async (_collection: string, options: FindManyOptions) => {
      const membership = options.where?.[0];
      if (membership?.field === "_id" && membership.op === "in" && Array.isArray(membership.value)) {
        const ids = new Set(membership.value);
        return [...rows].filter(([id]) => ids.has(id)).map(([id, row]) => {
          return { ...row, _id: id };
        });
      }
      const field = options.orderBy?.[0].field ?? "";
      const [lower, upper] = options.where ?? [];
      expect(options.orderBy).toEqual([{ field, direction: "desc" }]);
      expect(lower).toMatchObject({ field, op: ">=" });
      expect(upper).toMatchObject({ field, op: "<" });
      return [...rows.values()].filter((row) => {
        return String(row[field]) >= String(lower.value) && String(row[field]) < String(upper.value);
      }).sort((left, right) => {
        if (left[field] === right[field]) {
          return 0;
        }
        return String(right[field]) < String(left[field]) ? -1 : 1;
      }).slice(0, options.limit);
    }),
  };
  return { db, rows, repo: new HeatingReportsRepository(db as unknown as DbClient) };
}

function dualStores(readSource: DbBackend = "firestore") {
  const firestore = setup();
  const mongo = setup();
  const clients = [firestore.db as unknown as DbClient, mongo.db as unknown as DbClient] as const;
  const otherSource = readSource === "firestore" ? "mongodb" : "firestore";
  return {
    active: new HeatingReportsRepository(new DualWriteAdapter(readSource, ...clients)),
    failover: new HeatingReportsRepository(new DualWriteAdapter(otherSource, ...clients)),
    primary: readSource === "firestore" ? firestore : mongo,
    secondary: readSource === "firestore" ? mongo : firestore,
  };
}

describe("immutable heating reports in dual-write mode", () => {
  it.each(["firestore", "mongodb"] as const)("repairs an existing manifest's missing member with %s primary", async (backend) => {
    const { active, failover, primary, secondary } = dualStores(backend);
    const manifest = { ...outage, id: "capture", itemKey: "summary", payload: { memberIds: [outage.id] } };
    // A previous publisher run left the manifest on both backends and a fact on only the primary.
    await primary.repo.saveIfNew(outage);
    await primary.repo.saveIfNew(manifest);
    await secondary.repo.saveIfNew(manifest);
    expect(await failover.findById(manifest.id)).toEqual(manifest);
    expect(await failover.findById(outage.id)).toBeNull();

    const replay = { ...outage, observedAt: "2026-12-11T00:00:00.000Z" };
    secondary.db.createOne.mockRejectedValueOnce(new Error("replica unavailable"));
    await expect(active.saveIfNew(replay)).rejects.toThrow("replica unavailable");
    expect(await active.saveIfNew(replay)).toBe(false);
    expect(await active.saveIfNew(replay)).toBe(false);
    expect(await failover.findById(outage.id)).toEqual(outage);
    expect(await active.findById(outage.id)).toEqual(outage);
    expect(secondary.rows.get(outage.id)).not.toHaveProperty("_id");
  });

  it.each(["firestore", "mongodb"] as const)("recovers the original indexed observation after switching away from %s", async (backend) => {
    const { failover, primary, secondary } = dualStores(backend);
    await primary.repo.saveIfNew(slide);
    expect(await failover.findById(slide.id)).toBeNull();

    const replay = { ...slide, observedAt: "2026-12-11T00:00:00.000Z" };
    expect(await failover.saveIfNew(replay)).toBe(false);
    expect(await failover.findById(slide.id)).toEqual(slide);
    expect(secondary.rows.get(slide.id)).toEqual(primary.rows.get(slide.id));
    expect((await failover.list({ source: slide.source })).reports).toEqual([slide]);
  });

  it("propagates a failed first mirror and repairs it on retry", async () => {
    const { active, failover, secondary } = dualStores();
    secondary.db.createOne.mockRejectedValueOnce(new Error("replica unavailable"));
    await expect(active.saveIfNew(slide)).rejects.toThrow("replica unavailable");
    expect(await active.findById(slide.id)).toEqual(slide);
    expect(await failover.findById(slide.id)).toBeNull();
    expect(await active.saveIfNew(slide)).toBe(false);
    expect(await failover.findById(slide.id)).toEqual(slide);
  });

  it("rejects a primary ID collision before attempting any secondary write", async () => {
    const { active, primary, secondary } = dualStores();
    await primary.repo.saveIfNew(slide);
    await expect(active.saveIfNew({ ...slide, payload: { count: 99 } })).rejects.toThrow("different content");
    expect(secondary.db.createOne).not.toHaveBeenCalled();
    expect(await active.findById(slide.id)).toEqual(slide);
  });

  it("refuses to overwrite a conflicting secondary on the first write or a replay", async () => {
    const { active, failover, secondary } = dualStores("mongodb");
    const conflict = { ...slide, payload: { count: 99 } };
    await secondary.repo.saveIfNew(conflict);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(active.saveIfNew(slide)).rejects.toThrow("different content");
      expect(await active.findById(slide.id)).toBeNull();
      expect(await failover.findById(slide.id)).toEqual(conflict);
    }
  });
});

describe("HeatingReportsRepository", () => {
  it("atomically preserves the first observation of each version and rejects ID collisions", async () => {
    const { repo, db } = setup();
    expect(await repo.saveIfNew(slide)).toBe(true);
    expect(await repo.saveIfNew({ ...slide, observedAt: "2026-12-11T00:00:00Z" })).toBe(false);
    expect(await repo.findById(slide.id)).toEqual(slide);
    expect(await repo.findById("missing")).toBeNull();
    await expect(repo.saveIfNew({ ...slide, payload: { count: 10 } })).rejects.toThrow("different content");
    await expect(repo.saveIfNew({ ...outage, id: slide.id })).rejects.toThrow("different content");
    expect(await repo.saveIfNew({ ...slide, id: "slide-b", payload: { count: 10 } })).toBe(true);
    db.createOne.mockRejectedValueOnce(new Error("backend unavailable"));
    await expect(repo.saveIfNew(outage)).rejects.toThrow("backend unavailable");
  });

  it("round trips arbitrary publisher JSON through both adapters' common storage representation", async () => {
    const { repo, rows } = setup();
    const payload = { "values.in.$C": [[23.4, 42.6], [23.5, 42.7]], "$dated": null, "име": "София" };
    await repo.saveIfNew({ ...slide, payload });
    expect(rows.get(slide.id)).not.toHaveProperty("payload");
    expect(rows.get(slide.id)?.payloadJson).toBe('{"$dated":null,"values.in.$C":[[23.4,42.6],[23.5,42.7]],"име":"София"}');
    expect((await repo.findById(slide.id))?.payload).toEqual(payload);
  });

  it("returns whole, disjoint pages even when observations share all dates", async () => {
    const { repo, db } = setup();
    await repo.saveIfNew(outage);
    await repo.saveIfNew({ ...outage, id: "zone", dataset: "zones" });
    await repo.saveIfNew({ ...outage, id: "old", reportDate: "2026-12-09" });
    const ids = Array.from({ length: 10 }, (_item, index) => {
      return "slide-" + String(index);
    });
    for (const id of ids) {
      await repo.saveIfNew({ ...slide, id });
    }
    await repo.saveIfNew({ ...slide, id: "earlier", reportDate: "2026-12-09" });
    const scope = { source: slide.source, reportDate: slide.reportDate, limit: 9 };
    const first = await repo.list(scope);
    expect(first.reports.map((report) => report.id)).toEqual([...ids].reverse().slice(0, 9));
    const cursor = first.nextCursor ?? "";
    expect(cursor).not.toBe("");
    expect(await repo.list({ ...scope, cursor })).toEqual({
      reports: [{ ...slide, id: ids[0] }], nextCursor: null,
    });
    await expect(repo.list({ ...scope, source: outage.source, cursor })).rejects.toThrow("Invalid cursor");
    await expect(repo.list({ ...scope, reportDate: undefined, cursor })).rejects.toThrow("Invalid cursor");
    await expect(repo.list({ ...scope, dataset: "slides", cursor })).rejects.toThrow("Invalid cursor");
    await expect(repo.list({ ...scope, cursor: "garbage" })).rejects.toThrow("Invalid cursor");
    const combined = await repo.list({ source: outage.source, reportDate: outage.reportDate });
    expect(combined.reports.map((report) => report.id)).toEqual(["zone", "outage"]);
    const outages = await repo.list({ source: outage.source, dataset: "outages" });
    expect(outages.reports.map((report) => report.id)).toEqual(["outage", "old"]);
    expect(db.findMany.mock.calls.every(([, options]) => (options.limit ?? 0) <= 8)).toBe(true);
  });

  it("resolves manifest member IDs only within the requested source and filters", async () => {
    const { repo, db } = setup();
    await repo.saveIfNew(outage);
    const filters = { source: outage.source, id: outage.id };
    expect(await repo.list(filters)).toEqual({ reports: [outage], nextCursor: null });
    for (const overrides of [
      { source: slide.source }, { dataset: "schools" as const }, { reportDate: "2026-12-09" }, { id: "absent" },
    ]) {
      expect(await repo.list({ ...filters, ...overrides })).toEqual({ reports: [], nextCursor: null });
    }
    await expect(repo.list({ ...filters, cursor: "abc" })).rejects.toThrow("Invalid heating report filters");
    expect(db.findMany).not.toHaveBeenCalled();
  });

  it("pages only matching municipal teams and outages using the publisher ID in each dataset", async () => {
    const { repo, rows, db } = setup();
    const outageId = "2026-12-10|ул-Кюри-" + "я".repeat(480);
    const nearMatch = outageId + "а";
    const team = { ...outage, dataset: "teams" as const, itemKey: "row:9", payload: { outageId } };
    const exactOutage = { ...outage, itemKey: "row:official", payload: { id: outageId } };
    await repo.saveIfNew(exactOutage);
    await repo.saveIfNew({ ...outage, id: "other-outage", payload: { id: nearMatch } });
    await repo.saveIfNew({ ...team, id: "older-team", reportDate: "2026-12-09" });
    await repo.saveIfNew({ ...team, id: "first-team" });
    await repo.saveIfNew({ ...team, id: "second-team" });
    await repo.saveIfNew({ ...team, id: "different-team", payload: { outageId: nearMatch } });
    await repo.saveIfNew({ ...team, id: "unassigned-team", payload: { id: outageId, outageId: null } });
    await repo.saveIfNew({ ...team, id: "team-summary", itemKey: "summary", payload: { outageId, memberIds: [] } });

    expect(rows.get("unassigned-team")).not.toHaveProperty("byOutage");
    expect(rows.get("team-summary")).not.toHaveProperty("byOutage");
    const filters = { source: outage.source, dataset: team.dataset, outageId };
    const day = { ...filters, reportDate: "2026-12-10", limit: 1 };
    const first = await repo.list(day);
    expect(first.reports.map((report) => report.id)).toEqual(["second-team"]);
    const cursor = first.nextCursor ?? "";
    expect(cursor.length).toBeGreaterThan(0);
    expect(cursor.length).toBeLessThanOrEqual(512);
    expect(Buffer.from(cursor, "base64url").toString("utf8")).not.toContain(outageId);
    expect((await repo.list({ ...day, cursor })).reports.map((report) => report.id)).toEqual(["first-team"]);
    expect((await repo.list(filters)).reports.map((report) => report.id)).toEqual(["second-team", "first-team", "older-team"]);
    expect((await repo.list({ ...filters, dataset: "outages" })).reports).toEqual([exactOutage]);
    const options = db.findMany.mock.lastCall?.[1];
    expect(options?.orderBy).toEqual([{ field: "byOutage", direction: "desc" }]);
    expect(options?.where?.[0].value).not.toContain(outageId);
    expect(JSON.stringify(options?.where ?? [])).not.toContain("ул-Кюри");

    expect((await repo.list({ ...filters, id: "first-team" })).reports).toHaveLength(1);
    expect((await repo.list({ ...filters, id: "different-team" })).reports).toHaveLength(0);
    await expect(repo.list({ ...day, outageId: nearMatch, cursor })).rejects.toThrow("Invalid cursor");
    await expect(repo.list({ ...day, outageId: undefined, cursor })).rejects.toThrow("Invalid cursor");
    await expect(repo.list({ ...day, dataset: "outages", cursor })).rejects.toThrow("Invalid cursor");
    await expect(repo.list({ ...day, reportDate: undefined, cursor })).rejects.toThrow("Invalid cursor");
    const unfiltered = await repo.list({ ...day, outageId: undefined });
    const oldCursor = unfiltered.nextCursor ?? "";
    expect(JSON.parse(Buffer.from(oldCursor, "base64url").toString("utf8"))).toHaveLength(4);
    await expect(repo.list({ ...day, cursor: oldCursor })).rejects.toThrow("Invalid cursor");
  });

  it("finds complete municipal captures at both observation boundaries regardless of publisher day", async () => {
    const { repo, rows } = setup();
    const since = "2026-12-11T00:00:00.000Z";
    const through = "2026-12-11T12:00:00.000Z";
    const capture = { ...outage, reportDate: "2026-12-08", itemKey: "summary", payload: { memberIds: [] } };
    for (const [id, observedAt] of [
      ["early", "2026-12-10T23:59:59.999Z"], ["first", since], ["last-a", through],
      ["last-z", through], ["late", "2026-12-11T12:00:00.001Z"],
    ]) {
      await repo.saveIfNew({ ...capture, id, observedAt });
    }
    await repo.saveIfNew({ ...slide, itemKey: "summary", observedAt: through, payload: { memberIds: [] } });
    await repo.saveIfNew({ ...capture, dataset: "teams", id: "team", observedAt: through });
    await repo.saveIfNew({ ...outage, itemKey: "row:member", observedAt: through });
    expect(rows.get("team")).not.toHaveProperty("byOutageCapture");
    expect(rows.get(slide.id)).not.toHaveProperty("byOutageCapture");
    expect(rows.get(outage.id)).not.toHaveProperty("byOutageCapture");
    await expect(repo.saveIfNew({ ...capture, id: "unfinished", payload: {} })).rejects.toThrow();
    await expect(repo.saveIfNew({ ...capture, id: "invalid-list", payload: { memberIds: ["../x"] } })).rejects.toThrow();
    const result = await repo.findMunicipalOutageCaptures("2026-12-11T02:00:00+02:00", through);
    expect(result.truncated).toBe(false);
    expect(result.captures.map(({ id }) => id)).toEqual(["last-z", "last-a", "first"]);
    const narrow = await repo.findMunicipalOutageCaptures("2026-12-11T00:00:00.0001Z", "2026-12-11T12:00:00.0001Z");
    expect(narrow.captures.map(({ id }) => id)).toEqual(["last-z", "last-a"]);
    await expect(repo.findMunicipalOutageCaptures("not an instant", through)).rejects.toThrow();

    const alien = rows.get(slide.id);
    if (!alien) {
      throw new Error("Missing test slide");
    }
    alien.byOutageCapture = through + "|" + slide.id;
    await expect(repo.findMunicipalOutageCaptures(since, through)).rejects.toThrow("index");
  });

  it("looks up the latest complete municipal team capture for one publisher day", async () => {
    const { repo, rows, db } = setup();
    const reportDate = "2026-12-10";
    const firstObserved = "2026-12-11T12:00:00.000Z";
    const member: HeatingReport = { ...outage, dataset: "teams", itemKey: "row:1", observedAt: firstObserved };
    const first: HeatingReport = { ...member, id: "capture-a", itemKey: "summary", payload: { memberIds: [member.id] } };
    const tied: HeatingReport = { ...first, id: "capture-b" };
    const empty: HeatingReport = {
      ...first, id: "empty", observedAt: "2026-12-11T12:00:00.001Z", payload: { memberIds: [] },
    };
    await repo.saveIfNew(member);
    await repo.saveIfNew(first);
    await repo.saveIfNew(tied);
    await repo.saveIfNew(empty);
    await repo.saveIfNew({ ...empty, id: "newer-day", reportDate: "2026-12-11" });
    await repo.saveIfNew({ ...empty, id: "outage-capture", dataset: "outages" });
    await repo.saveIfNew({ ...slide, itemKey: "summary", observedAt: empty.observedAt, payload: { memberIds: [] } });
    expect(rows.get(member.id)).not.toHaveProperty("byTeamDayCapture");
    expect(rows.get(slide.id)).not.toHaveProperty("byTeamDayCapture");
    expect(rows.get("outage-capture")).not.toHaveProperty("byTeamDayCapture");
    expect(await repo.findLatestMunicipalTeamCapture(reportDate)).toEqual(empty);
    expect(await repo.findLatestMunicipalTeamCapture(reportDate, "2026-12-11T14:00:00.0001+02:00")).toEqual(tied);
    expect(db.findMany.mock.lastCall?.[1]).toMatchObject({
      orderBy: [{ field: "byTeamDayCapture", direction: "desc" }],
      limit: 1,
    });
    expect(await repo.findLatestMunicipalTeamCapture("2026-12-09")).toBeNull();
    expect(await repo.findLatestMunicipalTeamCapture(reportDate, "2026-12-11T11:59:59Z")).toBeNull();
    await expect(repo.findLatestMunicipalTeamCapture("2026-02-29")).rejects.toThrow();
    await expect(repo.findLatestMunicipalTeamCapture(reportDate, "2026-12-11")).rejects.toThrow();
    await expect(repo.saveIfNew({ ...first, id: "incomplete", payload: {} })).rejects.toThrow();
    await expect(repo.saveIfNew({ ...first, id: "invalid-list", payload: { memberIds: ["../x"] } })).rejects.toThrow();

    const row = rows.get(member.id);
    if (!row) {
      throw new Error("Missing test team record");
    }
    row.byTeamDayCapture = [reportDate, "2026-12-11T12:00:00.002Z", member.observedAt, member.id].join("|");
    await expect(repo.findLatestMunicipalTeamCapture(reportDate)).rejects.toThrow("index");
  });

  it("orders crew captures by source read time while honoring the publication cutoff", async () => {
    const { repo, db } = setup();
    const capture: HeatingReport = {
      ...outage, dataset: "teams", itemKey: "summary", payload: { memberIds: [] },
    };
    const published = { ...capture, id: "published", observedAt: "2026-12-11T09:30:00.000Z" };
    const latest = {
      ...capture, id: "latest", observedAt: "2026-12-11T12:00:00.000Z",
      payload: { ...capture.payload, sourceReadAt: "2026-12-11T12:30:00+02:00" },
    };
    await repo.saveIfNew(published);
    await repo.saveIfNew(latest);
    for (let i = 0; i < 10; i++) {
      await repo.saveIfNew({
        ...capture, id: "stale-" + i, observedAt: "2026-12-11T13:00:00.000Z",
        payload: { ...capture.payload, sourceReadAt: "2026-12-11T10:00:00.000Z" },
      });
    }
    expect(await repo.findLatestMunicipalTeamCapture(capture.reportDate)).toEqual(latest);
    db.findMany.mockClear();
    expect(await repo.findLatestMunicipalTeamCapture(capture.reportDate, "2026-12-11T11:00:00Z")).toEqual(published);
    expect(db.findMany.mock.calls.map(([, options]) => options.limit)).toEqual([1, 8, 8]);
    expect(await repo.findLatestMunicipalTeamCapture(capture.reportDate, latest.observedAt)).toEqual(latest);
    await expect(repo.saveIfNew({
      ...latest, id: "read-after-publication",
      payload: { ...capture.payload, sourceReadAt: "2026-12-11T12:00:00.0001Z" },
    })).rejects.toThrow("source read time");
  });

  it("bounds capture reads and reports truncation before incomplete history can be used", async () => {
    const { repo, rows, db } = setup();
    const capture = { ...outage, id: "base", itemKey: "summary", payload: { memberIds: [] } };
    await repo.saveIfNew(capture);
    const entry = rows.get("base");
    if (!entry) {
      throw new Error("Missing test capture");
    }
    rows.clear();
    for (let i = 0; i < 2001; i++) {
      const id = "capture-" + String(i).padStart(4, "0");
      const suffix = [capture.reportDate, capture.observedAt, id].join("|");
      rows.set(id, {
        ...entry, id, bySource: capture.source + "|" + suffix,
        byDataset: [capture.source, capture.dataset, suffix].join("|"),
        byOutageCapture: capture.observedAt + "|" + id,
      });
    }
    const query = () => repo.findMunicipalOutageCaptures(capture.observedAt, capture.observedAt);
    const overflow = await query();
    expect(overflow.truncated).toBe(true);
    expect(overflow.captures).toHaveLength(2000);
    expect(overflow.captures.at(-1)?.id).toBe("capture-0001");
    expect(db.findMany.mock.calls.every(([, options]) => (options.limit ?? 0) <= 64)).toBe(true);
    rows.delete("capture-0000");
    expect((await query()).truncated).toBe(false);
  });

  it("batches requested member IDs, validates each returned document, and omits missing IDs", async () => {
    const { repo, db, rows } = setup();
    const ids = Array.from({ length: 61 }, (_, i) => "member-" + i);
    for (const id of ids) {
      await repo.saveIfNew({ ...outage, id });
    }
    await repo.saveIfNew(slide);
    expect(await repo.findByIds([])).toEqual([]);
    expect(db.findMany).not.toHaveBeenCalled();
    const members = await repo.findByIds([...ids, ids[1], "missing"]);
    expect(members.map(({ id }) => id).sort()).toEqual([...ids].sort());
    expect(db.findMany.mock.calls.map(([, options]) => options.limit)).toEqual([30, 30, 2]);
    await expect(repo.findByIds(["bad/id"])).rejects.toThrow();
    const stored = rows.get(slide.id);
    if (!stored) {
      throw new Error("Missing test slide");
    }
    db.findMany.mockResolvedValueOnce([stored]);
    await expect(repo.findByIds([ids[0]])).rejects.toThrow("Unexpected report");
    rows.set(ids[0], { ...stored, id: ids[0] });
    await expect(repo.findByIds([ids[0]])).rejects.toThrow("index");
  });

  it("rejects a stored outage index that disagrees with the original payload", async () => {
    const { repo, rows } = setup();
    await repo.saveIfNew({ ...outage, payload: { id: "A" } });
    const row = rows.get(outage.id);
    if (!row) {
      throw new Error("Missing test row");
    }
    row.payloadJson = JSON.stringify({ id: "B" });
    await expect(repo.list({ source: outage.source, dataset: "outages", outageId: "A" })).rejects.toThrow("index");
    await expect(repo.findById(outage.id)).rejects.toThrow("index");
  });

  it("fails closed if a stored row's publisher differs from its index", async () => {
    const { repo, rows } = setup();
    await repo.saveIfNew(slide);
    const row = rows.get(slide.id);
    if (!row) {
      throw new Error("Expected persisted slide");
    }
    Object.assign(row, { source: outage.source, dataset: outage.dataset });
    await expect(repo.list({ source: slide.source })).rejects.toThrow("index");
    await expect(repo.findById(slide.id)).rejects.toThrow("index");
  });

  it("keeps oversized payloads out of storage and returns a cursor when bytes fill a page", async () => {
    const { repo } = setup();
    const payload = { text: "я".repeat(280_000) };
    await repo.saveIfNew({ ...slide, payload });
    await repo.saveIfNew({ ...slide, id: "slide-b", payload });
    const first = await repo.list({ source: slide.source });
    expect(first.reports).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(1024 * 1024);
    const second = await repo.list({ source: slide.source, cursor: first.nextCursor ?? "" });
    expect(second.reports).toHaveLength(1);
    expect(second.reports[0].id).not.toBe(first.reports[0].id);
    expect(second.nextCursor).toBeNull();
    await expect(repo.saveIfNew({ ...slide, payload: { text: "я".repeat(400_000) } })).rejects.toThrow("768 KiB");
  });

  it("validates source ownership, real dates, provenance and JSON types before writing", async () => {
    const { repo, db } = setup();
    for (const overrides of [
      { dataset: outage.dataset }, { id: "../bad" }, { reportDate: "2026-02-29" },
      { observedAt: "2026-12-11" }, { sourceUrl: "" }, { sourceUrl: "javascript:value" },
      { payload: { count: Number.NaN } }, { payload: { value: undefined } },
    ]) {
      await expect(repo.saveIfNew({ ...slide, ...overrides })).rejects.toThrow();
    }
    expect(db.createOne).not.toHaveBeenCalled();
    for (const limit of [0, 1.5, 101]) {
      await expect(repo.list({ source: slide.source, limit })).rejects.toThrow("Invalid heating report filters");
    }
    await expect(repo.list({ source: slide.source, dataset: outage.dataset })).rejects.toThrow();
    expect(db.findMany).not.toHaveBeenCalled();
  });
});
