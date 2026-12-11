import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidHeatingReportQuery, type HeatingReportFilters } from "@oboapp/shared";
import { GET } from "./route";

const { captureException, getDb, findMessage, findDocument, findLink, list } = vi.hoisted(() => ({
  captureException: vi.fn(), getDb: vi.fn(), findMessage: vi.fn(),
  findDocument: vi.fn(), findLink: vi.fn(), list: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("@/lib/db", () => ({ getDb }));

const incident = "4tpzgk2kna420v742ejnfkvpbv";
const message = { source: "toplo-bg", locality: "bg.sofia", sourceDocumentId: "source-id",
  timespanStart: new Date("2026-12-11T00:15:00Z") };
const document = { sourceType: message.source, locality: message.locality,
  url: `https://toplo.bg/incidents/${incident}`, timespanStart: "2026-12-11T00:15:00Z" };
const decision = { status: "matched", startAt: "2026-12-10T22:15:00Z", candidates: [{ outageId: "авария" }] };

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
    getDb.mockResolvedValue({ messages: { findById: findMessage }, sources: { findById: findDocument },
      heatingOutageLinks: { findLatestForToplo: findLink }, heatingReports: { list } });
    findMessage.mockResolvedValue(message);
    findDocument.mockResolvedValue(document);
    findLink.mockResolvedValue(decision);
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

  it("returns only members of the latest completed publication per day despite interrupted and corrected reads", async () => {
    const payload = { location: " ул. Шипка ", work: "Ремонт", equipment: ["invalid"], zone: {}, private: "omit" };
    const newest = "2026-12-11";
    const previous = "2026-12-10";
    const rows = [
      { id: "interrupted", reportDate: newest, payload: { work: "Незавършено извличане" } },
      { id: "first", reportDate: newest, payload },
      { id: "superseded", reportDate: newest, payload: { work: "Стара версия" } },
      { id: "second", reportDate: newest, payload: { equipment: "Багер" } },
      { id: "older", reportDate: previous, payload: { work: "Оглед" } },
    ];
    list.mockImplementation(({ outageId, reportDate, cursor }: HeatingReportFilters) => {
      if (outageId) {
        return { reports: rows, nextCursor: "next-outage-page" };
      }
      if (reportDate === newest && !cursor) {
        return { reports: [{ itemKey: "row:1" }], nextCursor: "next-manifest-page" };
      }
      const currentIds = reportDate === newest ? ["first", "second"] : ["older"];
      return {
        reports: [
          { itemKey: "summary", payload: { memberIds: currentIds } },
          { itemKey: "summary", payload: { memberIds: ["superseded"] } },
        ],
        nextCursor: "unneeded-manifest-page",
      };
    });
    const response = await request(undefined, "current-outage-page");
    expect(response.status).toBe(200);
    expect(findDocument).toHaveBeenCalledExactlyOnceWith("source-id");
    expect(findLink).toHaveBeenCalledExactlyOnceWith(incident, "bg.sofia");
    const feed = { source: "sofia-heating-dashboard", dataset: "teams" };
    expect(list).toHaveBeenCalledTimes(4);
    expect(list).toHaveBeenCalledWith({ ...feed, outageId: "авария", limit: 20, cursor: "current-outage-page" });
    expect(list).toHaveBeenCalledWith({ ...feed, reportDate: newest, limit: 1 });
    expect(list).toHaveBeenCalledWith({ ...feed, reportDate: newest, limit: 16, cursor: "next-manifest-page" });
    expect(list).toHaveBeenCalledWith({ ...feed, reportDate: previous, limit: 1 });
    expect(await response.json()).toEqual({ history: { nextCursor: "next-outage-page", days: [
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
        reports: [{ id: "included", reportDate: "2026-12-11", payload: { work: "Оглед" } }],
        nextCursor: "more-outage-history",
      }).mockResolvedValueOnce({
        reports: [
          { itemKey: "summary", payload: { memberIds } },
          { itemKey: "summary", payload: { memberIds: ["included"] } },
        ],
        nextCursor: null,
      });
      expect(await (await request()).json()).toEqual({ history: { days: [], nextCursor: "more-outage-history" } });
      expect(list).toHaveBeenCalledTimes(2);
    },
  );

  it("bounds the search and hides unconfirmed assignments when no completed team report is found", async () => {
    let page = 0;
    list.mockImplementation(({ outageId }: HeatingReportFilters) => {
      if (outageId) {
        return { reports: [{ id: "orphan", reportDate: "2026-12-11", payload: { work: "Ремонт" } }], nextCursor: null };
      }
      page++;
      return { reports: [{ itemKey: "row:1" }], nextCursor: `manifest-page-${page}` };
    });
    expect(await (await request()).json()).toEqual({ history: null });
    expect(page).toBe(5);
  });

  it.each(["", "=", "a".repeat(513)])("rejects malformed or oversized cursors before database access", async (cursor) => {
    expect((await request(undefined, cursor)).status).toBe(400);
    expect(getDb).not.toHaveBeenCalled();
  });

  it("rechecks the latest match and binds each cursor request to its municipal outage", async () => {
    list.mockRejectedValue(new InvalidHeatingReportQuery("Cursor belongs to the previous outage"));
    const response = await request(undefined, "oldCursor");
    expect(response.status).toBe(400);
    expect(findLink).toHaveBeenCalledExactlyOnceWith(incident, "bg.sofia");
    expect(list).toHaveBeenCalledExactlyOnceWith({ source: "sofia-heating-dashboard", dataset: "teams",
      outageId: "авария", limit: 20, cursor: "oldCursor" });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("can continue past an empty display page without treating it as a revoked match", async () => {
    list.mockResolvedValue({ reports: [], nextCursor: "older" });
    expect(await (await request()).json()).toEqual({ history: { days: [], nextCursor: "older" } });
    list.mockResolvedValue({ reports: [], nextCursor: null });
    expect(await (await request(undefined, "older")).json()).toEqual({ history: { days: [], nextCursor: null } });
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
