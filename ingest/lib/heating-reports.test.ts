import { DualWriteAdapter, HeatingReportsRepository, SOURCES_COLLECTION, type DbClient, type OboDb } from "@oboapp/db";
import { describe, expect, it, vi } from "vitest";
import { heatingReportId, heatingReportSink, type HeatingReportInput } from "./heating-reports";

const bulletin: HeatingReportInput = {
  source: "sofia-heating-bulletin",
  dataset: "bulletin-text",
  itemKey: "2026-12-10",
  reportDate: "2026-12-10",
  sourceUrl: "https://docs.google.com/document/d/example/edit",
  payload: { count: 716, breakdown: { planned: 25, pressure: 528 } },
};

function testDb() {
  const versions = new Set<string>();
  const records = new Map<string, Record<string, unknown>>();
  const client = {
    createOne: vi.fn(async (collection: string, data: Record<string, unknown>, id: string) => {
      const key = collection + "/" + id;
      if (records.has(key)) {
        throw Object.assign(new Error("Already exists"), { code: 6 });
      }
      records.set(key, data);
    }),
    findOne: vi.fn(async (collection: string, id: string) => {
      return records.get(collection + "/" + id) ?? null;
    }),
  };
  const heatingReports = {
    saveIfNew: vi.fn(async (report: { id: string }) => {
      versions.add(report.id);
    }),
  };
  const sink = heatingReportSink({ heatingReports, client } as unknown as OboDb);
  return { sink, versions, records, client };
}

function testReplica() {
  const records = new Map<string, Record<string, unknown>>();
  const createOne = vi.fn(async (collection: string, data: Record<string, unknown>, id: string) => {
    const key = collection + "/" + id;
    if (records.has(key)) {
      throw Object.assign(new Error("Already exists"), { code: 6 });
    }
    records.set(key, { ...data });
    return id;
  });
  const insertOne = vi.fn(async (collection: string, data: Record<string, unknown>, id: string) => {
    return createOne(collection, data, id);
  });
  const findOne = vi.fn(async (collection: string, id: string) => {
    return records.get(collection + "/" + id) ?? null;
  });
  return { client: { createOne, insertOne, findOne } as unknown as DbClient, records, createOne, insertOne };
}

function testDualSink() {
  const primary = testReplica();
  const secondary = testReplica();
  const client = new DualWriteAdapter("firestore", primary.client, secondary.client);
  let minute = 0;
  const now = () => new Date(Date.UTC(2026, 11, 11, 10, minute++));
  const sink = heatingReportSink({ client, heatingReports: new HeatingReportsRepository(client) } as OboDb, now);
  return { primary, secondary, sink };
}

describe("heating report evidence", () => {
  it("recognizes reordered fields, keeps corrections and never combines publishers", async () => {
    const { sink, versions, records } = testDb();
    await sink.save(bulletin);
    await sink.save({ ...bulletin, payload: { breakdown: { pressure: 528, planned: 25 }, count: 716 } });
    expect(versions.size).toBe(1);
    await sink.save({ ...bulletin, payload: { count: 717 } });
    await sink.save({ ...bulletin, source: "toplo-bg-news", dataset: "slides" });
    expect(versions.size).toBe(3);
    expect(records.size).toBe(0);
  });

  it("can finish a failed message handoff on retry without resetting a processed source", async () => {
    const { sink, client, records, versions } = testDb();
    const item = { ...bulletin, message: { title: "Repair", text: "Address and repair date", publishedOn: "2026-12-11" } };
    client.createOne.mockRejectedValueOnce(new Error("unavailable"));
    await expect(sink.save(item)).rejects.toThrow("unavailable");
    expect(versions.size).toBe(1);
    await sink.save(item);
    const [raw] = records.values();
    expect(raw).toMatchObject({
      sourceType: bulletin.source,
      deepLinkUrl: bulletin.sourceUrl,
      locality: "bg.sofia",
      processed: false,
      datePublished: "2026-12-11",
    });
    raw.processed = true;
    await sink.save(item);
    expect(records.size).toBe(1);
    expect(raw.processed).toBe(true);
    await sink.save({ ...item, payload: { count: 717 } });
    expect(versions.size).toBe(2);
    expect(records.size).toBe(1);
  });

  it("only queues the new article when another notice is added to the same daily report", async () => {
    const { sink, records, versions } = testDb();
    const first = { title: "Bulletin", text: "Repairs at the first school." };
    const second = { title: "Bulletin", text: "Repairs at the second school." };
    const initial = { ...bulletin, payload: { sections: [first.text] }, messages: [first] };
    const updated = {
      ...bulletin,
      payload: { sections: [second.text, first.text] },
      messages: [second, first],
    };

    await sink.save(initial);
    const [existing] = records.values();
    existing.processed = true;
    await sink.save(updated);

    expect(versions.size).toBe(2);
    expect([...records.values()]).toEqual([
      expect.objectContaining({ message: first.text, processed: true, heatingReportId: heatingReportId(initial) }),
      expect.objectContaining({ message: second.text, processed: false, heatingReportId: heatingReportId(updated) }),
    ]);
  });

  it("repairs a failed notice mirror and preserves existing notice processing on either backend", async () => {
    const { primary, secondary, sink } = testDualSink();
    const input = {
      ...bulletin,
      message: { title: "Bulletin", text: "Repairs at a school." },
    };
    const immutableCreate = secondary.createOne.getMockImplementation();
    if (!immutableCreate) {
      throw new Error("Missing replica implementation");
    }
    secondary.createOne.mockImplementation(async (collection, data, id) => {
      if (collection === SOURCES_COLLECTION) {
        throw new Error("Cannot write the notice");
      }
      return immutableCreate(collection, data, id);
    });
    secondary.insertOne.mockRejectedValueOnce(new Error("Cannot write the notice"));

    await expect(sink.save(input)).rejects.toThrow("Cannot write the notice");
    const notice = [...primary.records.entries()].find(([key]) => {
      return key.startsWith(SOURCES_COLLECTION + "/");
    });
    if (!notice) {
      throw new Error("Expected the primary to retain the notice");
    }
    const [key, raw] = notice;
    expect(secondary.records.has(key)).toBe(false);
    raw.processed = true;
    secondary.createOne.mockImplementation(immutableCreate);

    await sink.save({ ...input, payload: { count: 717 } });
    const repaired = secondary.records.get(key);
    expect(repaired).toEqual(raw);
    if (!repaired) {
      throw new Error("Expected the secondary notice to be repaired");
    }

    repaired.processed = false;
    await sink.save(input);
    expect(primary.records.get(key)?.processed).toBe(true);
    expect(secondary.records.get(key)?.processed).toBe(false);
  });

  it("retains a later capture when a publisher returns to earlier contents", async () => {
    const saveIfNew = vi.fn();
    const db = { heatingReports: { saveIfNew } } as unknown as OboDb;
    let tick = 0;
    const sink = heatingReportSink(db, () => new Date(Date.UTC(2026, 11, 11, 10, tick++)));
    for (const members of [["a"], ["b"], ["a"]]) {
      await sink.save({ ...bulletin, capture: true, payload: { members } });
    }
    const ids = saveIfNew.mock.calls.map(([record]) => record.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("keeps the first claimed transcription and tracks its completion separately", async () => {
    const { sink } = testDb();
    const winner = { memberIds: ["stationReport"], transcription: { stations: 42 } };
    const loser = { memberIds: ["otherStationReport"], transcription: { stations: 43 } };
    const pending = { ...winner, complete: false };
    const completed = { memberIds: winner.memberIds, complete: true };
    expect(await sink.getSlideCheckpoint("article", "first")).toBeNull();
    expect(await sink.claimSlide("article", "first", winner)).toEqual(pending);
    expect(await sink.claimSlide("article", "first", loser)).toEqual(pending);
    expect(await sink.getSlideCheckpoint("article", "first")).toEqual(pending);
    await sink.completeSlide("article", "first");
    await sink.completeSlide("article", "first");
    expect(await sink.claimSlide("article", "first", loser)).toEqual(completed);
    expect(await sink.getSlideCheckpoint("article", "first")).toEqual(completed);
    expect(await sink.getSlideCheckpoint("article", "replacement")).toBeNull();
    expect(await sink.getSlideCheckpoint("another-article", "first")).toBeNull();
  });

  it("recognizes earlier checkpoints that were saved after the handoff", async () => {
    const { sink, records, client } = testDb();
    await sink.claimSlide("article", "first", { memberIds: ["stationReport"], transcription: {} });
    const [key] = records.keys();
    records.set(key, {
      articleUrl: "article",
      fingerprint: "first",
      memberIds: ["stationReport"],
      completedAt: "2026-12-11T12:00:00.000Z",
    });
    client.findOne.mockClear();

    expect(await sink.getSlideCheckpoint("article", "first"))
      .toEqual({ memberIds: ["stationReport"], complete: true });
    expect(client.findOne).toHaveBeenCalledTimes(1);
  });

  it("repairs a completion marker before reporting a slide as complete", async () => {
    const { primary, secondary, sink } = testDualSink();
    await sink.claimSlide("article", "first", { memberIds: ["stationReport"], transcription: {} });
    secondary.createOne.mockRejectedValueOnce(new Error("Cannot write completion"));
    await expect(sink.completeSlide("article", "first")).rejects.toThrow("Cannot write completion");
    expect(primary.records.size).toBe(2);
    expect(secondary.records.size).toBe(1);

    expect(await sink.getSlideCheckpoint("article", "first"))
      .toEqual({ memberIds: ["stationReport"], complete: true });
    expect(secondary.records).toEqual(primary.records);
  });

  it("validates source and dataset in a database-free preview", async () => {
    const sink = heatingReportSink(null);
    await expect(sink.save({ ...bulletin, dataset: "slides" })).rejects.toThrow();
    await expect(sink.save(bulletin)).resolves.toBeUndefined();
  });
});
