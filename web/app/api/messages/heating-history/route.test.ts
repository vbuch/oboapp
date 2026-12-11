import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidHeatingReportQuery, type HeatingReportFilters } from "@oboapp/shared";
import { GET } from "./route";

const { captureException, getDb, findMessage, findDocument, findLink, list, findCapture } = vi.hoisted(() => ({
  captureException: vi.fn(), getDb: vi.fn(), findMessage: vi.fn(),
  findDocument: vi.fn(), findLink: vi.fn(), list: vi.fn(), findCapture: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("@/lib/db", () => ({ getDb }));

const incident = "4tpzgk2kna420v742ejnfkvpbv";
const message = { source: "toplo-bg", locality: "bg.sofia", sourceDocumentId: "source-id",
  timespanStart: new Date("2026-12-11T00:15:00Z") };
const document = { sourceType: message.source, locality: message.locality,
  url: `https://toplo.bg/incidents/${incident}`, timespanStart: "2026-12-11T00:15:00Z" };
const decision = { status: "matched", startAt: "2026-12-10T22:15:00Z", candidates: [{ outageId: "авария" }] };

const initialCutoff = "2026-12-11T12:00:00.000Z";
const observation = "2026-12-11T10:00:00.000Z";

function encodeCursor(continuation: string, through = initialCutoff): string {
  return Buffer.from(JSON.stringify({ through, continuation })).toString("base64url");
}

function request(id = "aB3xYz12", cursor?: string) {
  const params = new URLSearchParams({ id });
  if (cursor !== undefined) {
    params.set("cursor", cursor);
  }
  return GET(new Request(`http://localhost/api/messages/heating-history?${params}`));
}

describe("municipal crew history for a Toplo message", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(initialCutoff));
    getDb.mockResolvedValue({ messages: { findById: findMessage }, sources: { findById: findDocument },
      heatingOutageLinks: { findLatestForToplo: findLink },
      heatingReports: { list, findLatestMunicipalTeamCapture: findCapture } });
    findMessage.mockResolvedValue(message);
    findDocument.mockResolvedValue(document);
    findLink.mockResolvedValue(decision);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("validates the message ID before accessing the database", async () => {
    expect((await request("bad")).status).toBe(400);
    expect(getDb).not.toHaveBeenCalled();
  });

  it("returns 404 only for a missing message", async () => {
    findMessage.mockResolvedValue(null);
    expect((await request()).status).toBe(404);
    expect(findDocument).not.toHaveBeenCalled();
  });

  it.each([{ source: "toplo-bg-news" }, { locality: "another.city" }, { sourceDocumentId: null }])(
    "skips messages without a Sofia Toplo source document (%o)", async (override) => {
      findMessage.mockResolvedValue({ ...message, ...override, eventId: "irrelevant" });
      expect(await (await request()).json()).toEqual({ history: null });
      expect(findDocument).not.toHaveBeenCalled();
    },
  );

  it.each([null, { sourceType: "other" }, { locality: "elsewhere" }, { url: "https://toplo.bg/ref_1012" },
    { url: "https://toplo.bg.example/incidents/item" }, { url: "https://toplo.bg/incidents/item/second" },
    { url: "https://toplo.bg/incidents/item?uid=another-incident" }])(
    "verifies the stored source ownership and canonical URL (%o)", async (override) => {
      findDocument.mockResolvedValue(override && { ...document, ...override });
      expect(await (await request()).json()).toEqual({ history: null });
      expect(findLink).not.toHaveBeenCalled();
    },
  );

  it.each([null, { status: "review", candidates: [{ outageId: "x" }] }, { status: "unmatched", candidates: [] },
    { ...decision, candidates: [] }, { ...decision, candidates: [{ outageId: "a" }, { outageId: "b" }] },
    { ...decision, startAt: null }])("requires one matched outage (%o)", async (result) => {
    findLink.mockResolvedValue(result);
    expect(await (await request()).json()).toEqual({ history: null });
    expect(list).not.toHaveBeenCalled();
  });

  it("rejects a reused source document when its projected occurrence starts at a different time", async () => {
    findMessage.mockResolvedValue({ ...message, timespanStart: "2026-12-10T22:15:00Z" });
    expect(await (await request()).json()).toEqual({ history: null });
    expect(list).not.toHaveBeenCalled();
  });

  it("uses only the latest completed publication for each day, even when newer rows were written", async () => {
    const payload = { location: " ул. Шипка ", work: "Ремонт", equipment: ["invalid"], zone: {}, private: "omit" };
    const newest = "2026-12-11";
    const previous = "2026-12-10";
    const rows = [
      { id: "interrupted", reportDate: newest, observedAt: observation, payload: { work: "Незавършено извличане" } },
      { id: "first", reportDate: newest, observedAt: observation, payload },
      { id: "superseded", reportDate: newest, observedAt: observation, payload: { work: "Стара версия" } },
      { id: "second", reportDate: newest, observedAt: observation, payload: { equipment: "Багер" } },
      { id: "older", reportDate: previous, observedAt: observation, payload: { work: "Оглед" } },
    ];
    list.mockResolvedValueOnce({ reports: rows, nextCursor: "next-outage-page" });
    findCapture.mockImplementation((date: string) => {
      const memberIds = date === newest ? ["first", "second"] : ["older"];
      return Promise.resolve({ payload: { memberIds } });
    });
    const response = await request(undefined, encodeCursor("current-outage-page"));
    expect(response.status).toBe(200);
    expect(findDocument).toHaveBeenCalledExactlyOnceWith("source-id");
    expect(findLink).toHaveBeenCalledExactlyOnceWith(incident, "bg.sofia");
    expect(list).toHaveBeenCalledExactlyOnceWith({ source: "sofia-heating-dashboard", dataset: "teams",
      outageId: "авария", limit: 20, cursor: "current-outage-page" });
    expect(findCapture.mock.calls).toEqual([[newest, initialCutoff], [previous, initialCutoff]]);
    expect(await response.json()).toEqual({ history: { nextCursor: encodeCursor("next-outage-page"), days: [
      { reportDate: "2026-12-11", entries: [
        { id: "first", location: "ул. Шипка", work: "Ремонт", equipment: null },
        { id: "second", location: null, work: null, equipment: "Багер" },
      ] },
      { reportDate: "2026-12-10", entries: [{ id: "older", location: null, work: "Оглед", equipment: null }] },
    ] } });
  });

  it.each([
    { memberIds: undefined }, { memberIds: ["unrelated"] },
    { memberIds: [] }, { memberIds: ["included", 4] },
  ])(
    "keeps pagination available when the latest complete membership excludes the row or is malformed (%o)",
    async ({ memberIds }) => {
      list.mockResolvedValueOnce({
        reports: [{ id: "included", reportDate: "2026-12-11", observedAt: observation, payload: { work: "Оглед" } }],
        nextCursor: "more-outage-history",
      });
      findCapture.mockResolvedValueOnce({ payload: { memberIds } });
      expect(await (await request()).json()).toEqual({ history: { days: [], nextCursor: encodeCursor("more-outage-history") } });
      expect(list).toHaveBeenCalledOnce();
      expect(findCapture).toHaveBeenCalledExactlyOnceWith("2026-12-11", initialCutoff);
    },
  );

  it("keeps the first page publication when a correction arrives before loading more", async () => {
    const correctionAt = "2026-12-11T15:00:00.000Z";
    const day = "2026-12-11";
    const original = { id: "original", reportDate: day, observedAt: observation, payload: { work: "Оглед" } };
    const remaining = { ...original, id: "remaining", payload: { work: "Ремонт" } };
    const corrected = { ...original, id: "corrected", observedAt: correctionAt };
    list.mockImplementation(({ cursor }: HeatingReportFilters) => {
      if (cursor) {
        return { reports: [corrected, remaining], nextCursor: null };
      }
      return { reports: [corrected, original], nextCursor: "next-outage-page" };
    });
    findCapture.mockImplementation((_day: string, through: string) => {
      return { payload: { memberIds: through < correctionAt ? ["original", "remaining"] : ["corrected"] } };
    });

    const first = await (await request()).json();
    expect(first.history.days[0].entries.map(({ id }: { id: string }) => id)).toEqual(["original"]);
    vi.setSystemTime(new Date(correctionAt));
    const older = await (await request(undefined, first.history.nextCursor)).json();
    expect(older.history.days[0].entries.map(({ id }: { id: string }) => id)).toEqual(["remaining"]);
    const fresh = await (await request()).json();
    expect(fresh.history.days[0].entries.map(({ id }: { id: string }) => id)).toEqual(["corrected"]);
    expect(findCapture.mock.calls).toEqual([[day, initialCutoff], [day, initialCutoff], [day, correctionAt]]);
  });

  it("hides unconfirmed assignments when there is no completed team report", async () => {
    list.mockResolvedValueOnce({
      reports: [{ id: "orphan", reportDate: "2026-12-11", observedAt: observation, payload: { work: "Ремонт" } }],
      nextCursor: null,
    });
    findCapture.mockResolvedValueOnce(null);
    expect(await (await request()).json()).toEqual({ history: null });
    expect(findCapture).toHaveBeenCalledExactlyOnceWith("2026-12-11", initialCutoff);
  });

  it.each(["", "=", "a".repeat(769), "plain", encodeCursor("cursor", "wrong")])(
    "rejects malformed or oversized cursors before database access (%s)", async (cursor) => {
      expect((await request(undefined, cursor)).status).toBe(400);
      expect(getDb).not.toHaveBeenCalled();
    },
  );

  it("rechecks the latest match and binds each cursor request to its municipal outage", async () => {
    list.mockRejectedValue(new InvalidHeatingReportQuery("Cursor belongs to the previous outage"));
    const response = await request(undefined, encodeCursor("oldCursor"));
    expect(response.status).toBe(400);
    expect(findLink).toHaveBeenCalledExactlyOnceWith(incident, "bg.sofia");
    expect(list).toHaveBeenCalledExactlyOnceWith({ source: "sofia-heating-dashboard", dataset: "teams",
      outageId: "авария", limit: 20, cursor: "oldCursor" });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("can continue past an empty display page without treating it as a revoked match", async () => {
    list.mockResolvedValue({ reports: [], nextCursor: "older" });
    expect(await (await request()).json()).toEqual({ history: { days: [], nextCursor: encodeCursor("older") } });
    list.mockResolvedValue({ reports: [], nextCursor: null });
    expect(await (await request(undefined, encodeCursor("older"))).json()).toEqual({ history: { days: [], nextCursor: null } });
  });

  it("uses the summer clock and leaves an empty crew history absent", async () => {
    const wall = "2026-07-12T00:15:00Z";
    findMessage.mockResolvedValue({ ...message, timespanStart: wall });
    findDocument.mockResolvedValue({ ...document, timespanStart: wall });
    findLink.mockResolvedValue({ ...decision, startAt: "2026-07-11T21:15:00Z" });
    list.mockResolvedValue({ reports: [], nextCursor: null });
    expect(await (await request()).json()).toEqual({ history: null });
    expect(list).toHaveBeenCalledOnce();
  });

  it("records the unexpected error without exposing database details", async () => {
    const error = new Error("backend details");
    list.mockRejectedValue(error);
    const response = await request();
    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error);
    expect(await response.text()).not.toContain(error.message);
  });
});
