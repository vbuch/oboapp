import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateSource } from "@oboapp/source-sdk";
import { createSource, createSourceWithDependencies } from "@oboapp/source-rayon-pancharevo-bg";
import { metadata } from "@oboapp/source-rayon-pancharevo-bg/metadata";
import sourceDefinition from "../../../shared/src/sources/rayon-pancharevo-bg";
import { crawl } from "./index";

vi.mock("@oboapp/source-rayon-pancharevo-bg", () => ({
  createSource: vi.fn(),
  createSourceWithDependencies: vi.fn(),
}));

const mocks = vi.hoisted(() => {
  return {
    db: {},
    getDb: vi.fn(),
    runSource: vi.fn(),
    info: vi.fn(),
  };
});
vi.mock("@/lib/db", () => {
  return { getDb: mocks.getDb };
});
vi.mock("@/sources/run-source", () => {
  return { runSource: mocks.runSource };
});
vi.mock("@/lib/logger", () => {
  return { logger: { info: mocks.info } };
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CRAWLER_PROXY_URL", "");
  mocks.getDb.mockResolvedValue(mocks.db);
  mocks.runSource.mockResolvedValue({ saved: 1, skipped: 2, failed: 0 });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("rayon-pancharevo-bg package entrypoint", () => {
  it("runs the published factory with its historical identity and reports totals", async () => {
    await crawl();
    expect(metadata.id).toBe("rayon-pancharevo-bg");
    expect(metadata.localities).toEqual(["bg.sofia"]);
    expect(metadata).toEqual(sourceDefinition);
    expect(mocks.runSource).toHaveBeenCalledExactlyOnceWith(mocks.db, metadata, expect.any(Function));
    const factory: CreateSource = mocks.runSource.mock.calls[0][2];
    const context = { locality: "bg.sofia" };
    await factory(context);
    expect(createSource).toHaveBeenCalledExactlyOnceWith(context);
    expect(createSourceWithDependencies).not.toHaveBeenCalled();
    expect(mocks.info).toHaveBeenCalledWith("Crawl complete", {
      sourceType: "rayon-pancharevo-bg",
      saved: 1,
      skipped: 2,
      failed: 0,
    });
  });

  it("passes the configured transport to the package at scan time", async () => {
    vi.stubEnv("CRAWLER_PROXY_URL", "http://proxy.invalid:8080");
    await crawl();
    const factory: CreateSource = mocks.runSource.mock.calls[0][2];
    await factory({ locality: "bg.sofia" });
    expect(createSourceWithDependencies).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      launchBrowser: expect.any(Function),
      readFeed: expect.any(Function),
    }));
    expect(createSource).not.toHaveBeenCalled();
  });

  it("propagates failed scans to the existing scheduler", async () => {
    mocks.runSource.mockRejectedValueOnce(new Error("Listing unavailable"));
    await expect(crawl()).rejects.toThrow("Listing unavailable");
  });
});
