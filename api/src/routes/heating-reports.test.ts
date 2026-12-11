import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAPIObject } from "openapi3-ts/oas30";
import { InvalidHeatingReportQuery } from "@oboapp/shared";
import app from "../index";
import { getDb } from "../lib/db";

vi.mock("../lib/db", () => ({ getDb: vi.fn() }));

const url = "/v1/heating-reports";
const headers = { "X-Api-Key": "test-key" };
const list = vi.fn();
const findLatestForToplo = vi.fn();
const increment = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PUBLIC_API_KEYS", "test-key");
  vi.stubEnv("PUBLIC_API_RATE_LIMIT_PER_MINUTE", "");
  vi.stubEnv("LOCALITY", "bg.sofia");
  list.mockResolvedValue({ reports: [], nextCursor: null });
  findLatestForToplo.mockResolvedValue(null);
  vi.mocked(getDb).mockResolvedValue({
    heatingReports: { list },
    heatingOutageLinks: { findLatestForToplo },
    apiUsageHourly: { increment },
    apiClients: { findByApiKey: vi.fn().mockResolvedValue(null) },
    apiRateLimitsMinute: { incrementAndGetCount: vi.fn().mockResolvedValue(2) },
  } as unknown as Awaited<ReturnType<typeof getDb>>);
});

describe("GET /v1/heating-links", () => {
  const linkPath = "/v1/heating-links";
  const query = linkPath + "?incidentId=toplo-item";

  it("returns the latest Sofia decision and its candidate evidence", async () => {
    const link = { toploIncidentId: "toplo-item", status: "matched", candidates: [{ outageId: "outage-1" }] };
    findLatestForToplo.mockResolvedValueOnce(link);
    const response = await app.request(query, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ link });
    expect(findLatestForToplo).toHaveBeenCalledWith("toplo-item", "bg.sofia");
    const empty = await app.request(query, { headers });
    expect(await empty.json()).toEqual({ link: null });
  });

  it("requires authentication and one valid ID, and limits lookup to Sofia", async () => {
    expect((await app.request(query)).status).toBe(401);
    expect((await app.request(query + "&incidentId=another", { headers })).status).toBe(400);
    expect((await app.request(linkPath + "?incidentId=%20", { headers })).status).toBe(400);
    vi.stubEnv("LOCALITY", "bg.plovdiv");
    expect((await app.request(query, { headers })).status).toBe(404);
    expect(findLatestForToplo).not.toHaveBeenCalled();
  });

  it("documents the lookup and its authentication", async () => {
    const response = await app.request("/v1/openapi");
    const document = await response.json() as OpenAPIObject;
    expect(document.paths?.[linkPath]?.get).toMatchObject({
      security: [{ ApiKeyAuth: [] }],
      parameters: [expect.objectContaining({ name: "incidentId", required: true })],
    });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /v1/heating-reports", () => {
  it("applies API key authentication, rate limiting and locality before listing", async () => {
    const query = url + "?source=toplo-bg-news";
    expect((await app.request(query)).status).toBe(401);
    vi.stubEnv("PUBLIC_API_RATE_LIMIT_PER_MINUTE", "1");
    expect((await app.request(query, { headers })).status).toBe(429);
    vi.stubEnv("PUBLIC_API_RATE_LIMIT_PER_MINUTE", "");
    vi.stubEnv("LOCALITY", "bg.plovdiv");
    expect((await app.request(query, { headers })).status).toBe(404);
    vi.stubEnv("LOCALITY", "");
    expect((await app.request(query, { headers })).status).toBe(500);
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    "source=toplo-bg-news&dataset=slides",
    "source=sofia-heating-bulletin&dataset=bulletin-text",
    "source=sofia-heating-dashboard&dataset=station-series",
  ])("returns independent results for %s", async (filters) => {
    const params = new URLSearchParams(filters);
    const page = { reports: [], nextCursor: null };
    const response = await app.request(url + "?" + filters + "&reportDate=2026-12-10&limit=2", { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(list).toHaveBeenCalledWith({ ...Object.fromEntries(params), reportDate: "2026-12-10", limit: 2 });
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=60");
    expect(increment).toHaveBeenCalledWith(expect.objectContaining({ endpoint: url, statusClass: "2xx" }));
  });

  it("serves a version by ID with its original provenance and unchanged payload", async () => {
    const report = {
      id: "v1", source: "toplo-bg-news", dataset: "slides", itemKey: "station-status",
      reportDate: "2026-12-10", sourceUrl: "https://toplo.bg/ref_1012",
      observedAt: "2026-12-10T12:15:00.000Z",
      payload: { kind: "station-status", metrics: [{ key: "supplied", percent: null, stations: 3 }] },
    };
    list.mockResolvedValueOnce({ reports: [report], nextCursor: null });
    const response = await app.request(url + "?source=toplo-bg-news&id=v1", { headers });
    expect(response.status).toBe(200);
    expect(list).toHaveBeenCalledWith({ source: report.source, id: report.id, limit: 25 });
    expect(await response.json()).toEqual({ reports: [report], nextCursor: null });
  });

  it.each(["outages", "teams"])("passes a publisher outage ID to the municipal %s archive", async (dataset) => {
    const filters = {
      source: "sofia-heating-dashboard",
      dataset,
      outageId: "2026-11-04-жк-дружба-1-бл-118",
      reportDate: "2026-12-11",
    };
    const response = await app.request(url + "?" + new URLSearchParams(filters), { headers });
    expect(response.status).toBe(200);
    expect(list).toHaveBeenCalledWith({ ...filters, limit: 25 });
  });

  it.each([
    "", "?source=bad", "?source=toplo-bg-news&source=sofia-heating-bulletin",
    "?source=toplo-bg-news&limit=101", "?source=toplo-bg-news&limit=0",
    "?source=toplo-bg-news&reportDate=2026-02-31", "?source=toplo-bg-news&dataset=teams",
    "?source=toplo-bg-news&id=member&cursor=abc", "?source=sofia-heating-dashboard&dataset=nonsense", "?source=toplo-bg-news&date=2026-12-11",
    "?source=toplo-bg-news&dataset=slides&outageId=example",
    "?source=sofia-heating-dashboard&outageId=example",
    "?source=sofia-heating-dashboard&dataset=schools&outageId=example",
    "?source=sofia-heating-dashboard&dataset=teams&outageId=%20example",
  ])("rejects malformed or mixed-source requests %s", async (query) => {
    expect((await app.request(url + query, { headers })).status).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });

  it("passes cursors through and distinguishes mismatched cursors from unavailable storage", async () => {
    const query = url + "?source=sofia-heating-dashboard&cursor=abc";
    list.mockRejectedValueOnce(new InvalidHeatingReportQuery("Invalid cursor for this query"));
    expect((await app.request(query, { headers })).status).toBe(400);
    expect(list).toHaveBeenCalledWith({ source: "sofia-heating-dashboard", cursor: "abc", limit: 25 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    list.mockRejectedValueOnce(new Error("Storage unavailable"));
    expect((await app.request(query, { headers })).status).toBe(500);
  });

  it("documents authentication, filters and public report fields in OpenAPI", async () => {
    const response = await app.request("/v1/openapi");
    const document = await response.json() as OpenAPIObject;
    expect(document.paths?.[url]?.get).toMatchObject({
      security: [{ ApiKeyAuth: [] }],
      parameters: expect.arrayContaining([
        expect.objectContaining({ name: "source", required: true }),
        expect.objectContaining({ name: "limit", schema: expect.objectContaining({ maximum: 100 }) }),
        ...["dataset", "reportDate", "cursor", "id", "outageId"].map((name) => {
          return expect.objectContaining({ name, required: false });
        }),
      ]),
      responses: { "400": expect.any(Object), "401": expect.any(Object), "429": expect.any(Object) },
    });
    expect(document.components?.schemas?.V1HeatingReportsResponse).toMatchObject({
      properties: {
        reports: { items: { properties: {
          sourceUrl: expect.any(Object), observedAt: expect.any(Object), payload: { type: "object" },
        } } },
        nextCursor: { nullable: true },
      },
    });
  });
});
