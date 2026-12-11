import { describe, expect, it, vi } from "vitest";
import type { HeatingOutageLink } from "@oboapp/shared";
import { DualWriteAdapter } from "../dual-write";
import type { DbClient, FindManyOptions } from "../types";
import { HEATING_OUTAGE_LINKS_COLLECTION, HeatingOutageLinksRepository } from "./heating-outage-links";

const day = "2026-12-10T09:00:00.000Z";
const nextDay = "2026-12-11T09:00:00.000Z";
const decision: HeatingOutageLink = {
  locality: "bg.sofia",
  toploIncidentId: "Content|Item/1",
  status: "matched",
  startAt: day,
  candidates: [{ outageId: "Авария|41", outageReportId: "report-1", matchedAddresses: ["ул. Искър 8"] }],
  toploObservedAt: day,
  municipalCaptureId: "capture-1",
  municipalObservedAt: day,
  evaluatedAt: day,
  ruleVersion: 1,
};
const unmatched: HeatingOutageLink = {
  ...decision,
  municipalCaptureId: "capture-2",
  municipalObservedAt: nextDay,
  evaluatedAt: nextDay,
  status: "unmatched",
  candidates: [],
};

function store() {
  const rows = new Map<string, Record<string, unknown>>();
  const client = {
    createOne: vi.fn(async (collection: string, value: Record<string, unknown>, id: string) => {
      expect(collection).toBe(HEATING_OUTAGE_LINKS_COLLECTION);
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
    findMany: vi.fn(async (collection: string, options: FindManyOptions) => {
      expect(collection).toBe(HEATING_OUTAGE_LINKS_COLLECTION);
      const [lower, upper] = options.where ?? [];
      expect(options.orderBy).toEqual([{ field: "byToplo", direction: "desc" }]);
      expect(lower).toMatchObject({ field: "byToplo", op: ">=" });
      expect(upper).toMatchObject({ field: "byToplo", op: "<" });
      expect(options.limit).toBe(1);
      const sorted = [...rows.entries()].filter(([, row]) => {
        return typeof row.byToplo === "string" && row.byToplo >= String(lower.value) && row.byToplo < String(upper.value);
      }).sort(([, left], [, right]) => {
        return String(left.byToplo) > String(right.byToplo) ? -1 : 1;
      });
      return sorted.slice(0, options.limit).map(([_id, row]) => {
        return { ...row, _id };
      });
    }),
  };
  const db = client as unknown as DbClient;
  return { rows, client, db, repo: new HeatingOutageLinksRepository(db) };
}

describe("heating outage link history", () => {
  it("keeps one outage owner across concurrent runs and out of the decision index", async () => {
    const { repo } = store();
    const { locality, toploIncidentId } = decision;
    const { outageId } = decision.candidates[0];
    expect(await repo.findMatchOwner(locality, outageId)).toBeNull();
    const first = repo.claimMatchOwner(locality, outageId, toploIncidentId);
    const second = repo.claimMatchOwner(locality, outageId, "another-item");
    const [winner, retry] = await Promise.all([first, second]);
    expect([toploIncidentId, "another-item"]).toContain(winner);
    expect(retry).toBe(winner);
    expect(await repo.findMatchOwner(locality, outageId)).toBe(winner);
    expect(await repo.findMatchOwner(locality, outageId + "x")).toBeNull();
    expect(await repo.findLatestForToplo(winner, locality)).toBeNull();
  });

  it("keeps every decision and returns the later evaluation after out-of-order delivery", async () => {
    const { rows, repo } = store();
    expect(await repo.findLatestForToplo(decision.toploIncidentId, "bg.sofia")).toBeNull();
    expect(await repo.save(unmatched)).toBe(true);
    expect(await repo.save(decision)).toBe(true);
    expect(await repo.save(decision)).toBe(false);
    expect(await repo.save(unmatched)).toBe(false);
    expect(rows.size).toBe(2);
    expect(await repo.findLatestForToplo(decision.toploIncidentId, "bg.sofia")).toEqual(unmatched);
    expect(await repo.findLatestForToplo(decision.toploIncidentId + "x", "bg.sofia")).toBeNull();
    expect(await repo.findLatestForToplo(decision.toploIncidentId, "other")).toBeNull();
  });

  it("deduplicates equivalent timestamps, unordered candidates, and repeated matched addresses", async () => {
    const { rows, repo } = store();
    const [a] = decision.candidates;
    const b = { ...a, outageId: "Авария|42", outageReportId: "report-2", matchedAddresses: ["ж.к. Изток", "ул. Искър 8"] };
    const review: HeatingOutageLink = { ...decision, startAt: null, status: "review", candidates: [a, b] };
    expect(await repo.save(review)).toBe(true);
    expect(await repo.save({
      ...review,
      evaluatedAt: "2026-12-10T09:00:00Z",
      municipalObservedAt: "2026-12-10T09:00:00Z",
      candidates: [{ ...b, matchedAddresses: [...b.matchedAddresses.toReversed(), b.matchedAddresses[0]] }, a],
    })).toBe(false);
    expect(rows.size).toBe(1);
    expect(await repo.findLatestForToplo(decision.toploIncidentId, "bg.sofia")).toEqual(review);
  });

  it("uses evidence times, numeric rule version, and content ID to break batch-time ties", async () => {
    const a = store();
    const b = store();
    const base = { ...decision, evaluatedAt: nextDay };
    const advanced = { ...base, toploObservedAt: nextDay, municipalObservedAt: nextDay };
    const newest = { ...advanced, ruleVersion: 10 };
    const alternate = { ...newest, municipalCaptureId: "capture-other" };
    const versions = [base, advanced, { ...advanced, ruleVersion: 2 }, newest, alternate];
    for (const version of versions) {
      await a.repo.save(version);
    }
    for (const version of versions.toReversed()) {
      await b.repo.save(version);
    }
    const latest = await a.repo.findLatestForToplo(decision.toploIncidentId, "bg.sofia");
    expect([newest, alternate]).toContainEqual(latest);
    expect(await b.repo.findLatestForToplo(decision.toploIncidentId, "bg.sofia")).toEqual(latest);
    expect([...a.rows.keys()].sort()).toEqual([...b.rows.keys()].sort());
  });

  it("rejects inconsistent evidence before it reaches either backend", async () => {
    const { client, repo } = store();
    for (const invalid of [
      { ...decision, candidates: [] },
      { ...decision, status: "unmatched" as const },
      { ...decision, status: "review" as const, candidates: [decision.candidates[0], decision.candidates[0]] },
      { ...decision, evaluatedAt: "2026-12-09T01:00:00Z" },
      { ...decision, municipalCaptureId: "" },
      { ...decision, ruleVersion: 0 },
    ]) {
      await expect(repo.save(invalid)).rejects.toThrow();
    }
    await expect(repo.save({
      ...decision, candidates: [{ ...decision.candidates[0], matchedAddresses: ["я".repeat(400_000)] }],
    })).rejects.toThrow("768 KiB");
    expect(client.createOne).not.toHaveBeenCalled();
  });

  it("rejects mismatched evidence, document IDs, indexes, and incident scope on reads", async () => {
    const { rows, repo, client } = store();
    await repo.save(decision);
    const [id, row] = [...rows.entries()][0];
    const latest = () => repo.findLatestForToplo(decision.toploIncidentId, "bg.sofia");
    for (const corrupt of [
      { ...row, decisionJson: null }, { ...row, _id: id + "x" }, { ...row, byToplo: "unrelated" },
      { ...row, decisionJson: JSON.stringify({ ...decision, ruleVersion: 2 }) },
    ]) {
      client.findMany.mockResolvedValueOnce([{ ...corrupt, _id: "_id" in corrupt ? String(corrupt._id) : id }]);
      await expect(latest()).rejects.toThrow();
    }
    client.findMany.mockResolvedValueOnce([{ ...row, _id: id }]);
    await expect(repo.findLatestForToplo("wrong incident", "bg.sofia")).rejects.toThrow("belong");
    rows.set(id, { ...row, byToplo: "incorrect" });
    await expect(repo.save(decision)).rejects.toThrow("index");
    expect(rows.get(id)?.byToplo).toBe("incorrect");
  });

  it("repairs a partial replication on retry after switching the read source", async () => {
    const firestore = store();
    const mongo = store();
    const primary = new HeatingOutageLinksRepository(new DualWriteAdapter("firestore", firestore.db, mongo.db));
    const failover = new HeatingOutageLinksRepository(new DualWriteAdapter("mongodb", firestore.db, mongo.db));
    mongo.client.createOne.mockRejectedValueOnce(new Error("replica unavailable"));
    await expect(primary.save(decision)).rejects.toThrow("replica unavailable");
    expect(await failover.findLatestForToplo(decision.toploIncidentId, "bg.sofia")).toBeNull();
    expect(await failover.save(decision)).toBe(false);
    expect(firestore.rows).toEqual(mongo.rows);
    expect(await failover.findLatestForToplo(decision.toploIncidentId, "bg.sofia")).toEqual(decision);
  });
});
