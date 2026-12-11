import { describe, expect, it } from "vitest";

import { INDEX_DEFINITIONS } from "./indexes";

describe("INDEX_DEFINITIONS", () => {
  const expectedMessageIndexes = [
    {
      name: "locality_timespanEnd_finalizedAt",
      spec: { locality: 1, timespanEnd: 1, finalizedAt: -1 },
    },
    {
      name: "locality_categories_timespanEnd_finalizedAt",
      spec: { locality: 1, categories: 1, timespanEnd: 1, finalizedAt: -1 },
    },
    {
      name: "locality_cityWide_timespanEnd_finalizedAt",
      spec: { locality: 1, cityWide: 1, timespanEnd: 1, finalizedAt: -1 },
    },
    {
      name: "locality_finalizedAt_crawledAt",
      spec: { locality: 1, finalizedAt: -1, crawledAt: -1 },
    },
  ];

  it("includes message indexes used by locality-scoped public consumers", () => {
    for (const expected of expectedMessageIndexes) {
      const index = INDEX_DEFINITIONS.find(
        (definition) =>
          definition.collection === "messages" &&
          definition.options?.name === expected.name,
      );

      expect(index?.spec).toEqual(expected.spec);
    }
  });

  it("does not reuse an index name within the same collection", () => {
    const seen = new Set<string>();

    for (const definition of INDEX_DEFINITIONS) {
      const name = definition.options?.name;
      if (!name) {
        continue;
      }

      const key = `${definition.collection}:${name}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it("indexes heating reports with a municipal outage ID", () => {
    expect(INDEX_DEFINITIONS).toContainEqual({
      collection: "heatingReports",
      spec: { byOutage: -1 },
      options: { name: "byOutage", sparse: true },
    });
  });

  it("indexes municipal outage capture times", () => {
    expect(INDEX_DEFINITIONS).toContainEqual({
      collection: "heatingReports",
      spec: { byOutageCapture: -1 },
      options: { name: "byOutageCapture", sparse: true },
    });
  });

  it("indexes complete municipal team captures by report day", () => {
    expect(INDEX_DEFINITIONS).toContainEqual({
      collection: "heatingReports",
      spec: { byTeamDayCapture: -1 },
      options: { name: "byTeamDayCapture", sparse: true },
    });
  });

  it("indexes the latest link decisions for a Toplo incident", () => {
    expect(INDEX_DEFINITIONS).toContainEqual({
      collection: "heatingOutageLinks",
      spec: { byToplo: -1 },
      options: { name: "byToplo" },
    });
  });

  it("indexes latest source observations within a locality", () => {
    expect(INDEX_DEFINITIONS).toContainEqual({
      collection: "sourceSnapshots",
      spec: { locality: 1, sourceType: 1, observedAt: -1 },
      options: { name: "locality_sourceType_observedAt" },
    });
  });
});
