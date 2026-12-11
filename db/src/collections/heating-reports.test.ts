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
