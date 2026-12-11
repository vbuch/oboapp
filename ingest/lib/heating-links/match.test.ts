import { describe, expect, it } from "vitest";
import { matchHeatingOutages, type MunicipalMatchOutage, type ToploMatchIncident } from "./match";

const incident: ToploMatchIncident = {
  id: "toplo-1",
  name: "Част от Център",
  reportedStart: "2026-12-07T13:20:00Z",
  type: "accident",
  addresses: 'Ул."Черковна"№№75А,75Б и 75В.',
};

const outage: MunicipalMatchOutage = {
  outageId: "municipal-1",
  reportId: "report-1",
  start: "2026-12-07T13:20:00+02:00",
  worksite: "ул.Черковна №75А",
  affectedAddresses: ["ул. Черковна 75А", "ул. Черковна 75Б", "ул. Черковна 75В"],
  kind: "outage",
};

describe("Sofia heating outage links", () => {
  it("uses the publisher start and exact numbered buildings with a winter offset", () => {
    expect(matchHeatingOutages([incident], [outage])).toEqual([{
      toploIncidentId: incident.id,
      startAt: "2026-12-07T11:20:00.000Z",
      status: "matched",
      candidates: [{
        outageId: outage.outageId,
        outageReportId: outage.reportId,
        matchedAddresses: ["ул. черковна 75а", "ул. черковна 75б", "ул. черковна 75в"],
      }],
    }]);
  });

  it.each([
    ["Част от Дружба 2", '"Цариградски комплекс" бл. 290', "ж.к.Дружба-2,Цариградски к-с,бл.290", ["ж.к. Дружба 2, бл. 290"]],
    ["Част от Слатина", 'ул. "Теменуга" №1, ул. "Стара Слатинска" №155', 'Стара слатинска" № 155', ["ул. Стара Слатинска"]],
    ["Част от Младост 3", "бл.бл. 332,333,334,335", 'ж.к."Младост" 3 бл. 332', ["ж.к. Младост 3, бл. 332"]],
    ["Част от Изток", 'ул."Ф.Ж.Кюри" №8, №10, стол на 119 СУ', "ж.к.Изток ул.Ф.Ж.Кюри №8", ["ул. Ф. Ж. Кюри 10"]],
    ["Част от Дружба 1", "бл. 113 и 118", "жк. Дружба 1 бл. 118", ["ж.к. Дружба 1, бл. 113", "ж.к. Дружба 1, бл. 118"]],
  ])("recognizes the numbered worksite in %s", (name, addresses, worksite, affectedAddresses) => {
    const result = matchHeatingOutages([{ ...incident, name, addresses }], [{ ...outage, worksite, affectedAddresses }]);
    expect(result[0].status).toBe("matched");
  });

  it("distinguishes numbers, suffixes, street types, neighborhoods, and district phases", () => {
    const matched = (addresses: string, worksite: string, name = "Част от Младост 1") => {
      return matchHeatingOutages([{ ...incident, name, addresses }], [{ ...outage, worksite, affectedAddresses: [] }])[0];
    };
    expect(matched("ул. Черковна 75А", "ул. Черковна №75A").status).toBe("matched");
    expect(matched("ул. Черковна 175А", "ул. Черковна №75А").status).toBe("unmatched");
    expect(matched("ул. Черковна 75Б", "ул. Черковна №75В").status).toBe("unmatched");
    expect(matched("ул. Черковна 75", "ул. Черковна №75А").status).toBe("unmatched");
    expect(matched("ул. Черковна 75А", "бул. Черковна №75А").status).toBe("unmatched");
    expect(matched("бл. 507", "ж.к. Младост 1А, бл. 507").status).toBe("unmatched");
    expect(matched("бл. 507", "ж.к. Младост 1, бл. 507", "Част от Дружба 1").status).toBe("unmatched");
  });

  it("retains affected-only matches for review", () => {
    const result = matchHeatingOutages([{
      ...incident, name: "Част от Дианабад", addresses: "бл.14, бл.15, бл.16, бл.17.",
    }], [{
      ...outage,
      worksite: "ж.к.Дианабад бл.13А",
      affectedAddresses: ["ж.к. Дианабад, бл. 14", "ж.к. Дианабад, бл. 15"],
    }]);
    expect(result[0]).toMatchObject({
      status: "review",
      candidates: [{ matchedAddresses: ["ж.к. дианабад, бл. 14", "ж.к. дианабад, бл. 15"] }],
    });
  });

  it("confirms entrances explicitly and sends missing or inconsistent entrances to review", () => {
    const inputs = [
      { ...incident, id: "absent", name: "Част от Мусагеница", addresses: "бл.86Б,87,88,88А,107,108" },
      { ...incident, id: "present", name: "Част от Мусагеница", addresses: "бл.87, вх.7" },
      { ...incident, id: "conflict", name: "Част от Мусагеница", addresses: "бл.87, вх.8" },
      { ...incident, id: "unknown", name: "Част от Мусагеница", addresses: "бл.87 и 88, вх.7" },
    ];
    const municipal = { ...outage, worksite: 'ж.к"Мусагеница" бл.87 вх.7', affectedAddresses: ["ж.к. Мусагеница, бл. 87"] };
    for (const [index, top] of inputs.entries()) {
      const expected = index === 1 ? "matched" : "review";
      expect(matchHeatingOutages([top], [municipal])[0].status).toBe(expected);
    }
  });

  it("excludes boundary descriptions, bare venues and unverified ranges", () => {
    for (const addresses of [
      "В карето между ул. Черковна №75А и ул. Врабча №10",
      "ж.к. Младост 3, в карето между ул. Черковна №75А и ул. Врабча №10",
      "ж.к. Младост 3, в карето между ул. Врабча №10;\nул. Черковна №75А",
      "Център, между ул. Черковна №75А и ул. Врабча №10",
      "Ул. Черковна",
      'М-н"Панда"/Мания/',
      "ул. Черковна №75А–76А",
    ]) {
      expect(matchHeatingOutages([{ ...incident, addresses }], [outage])[0].status).toBe("unmatched");
    }
  });

  it("can use a numbered address listed before a separate boundary clause", () => {
    const addresses = "ул. Черковна №75А; ж.к. Младост 3, в карето между ул. Врабча №10;\nул. Витоша №12";
    expect(matchHeatingOutages([{ ...incident, addresses }], [outage])[0]).toMatchObject({
      status: "matched",
      candidates: [{ matchedAddresses: ["ул. черковна 75а"] }],
    });
  });

  it("does not promote a trailing boundary line after another numbered address", () => {
    const addresses = "ул. Шипка №5; ж.к. Младост 3, в карето между ул. Врабча №10;\nул. Черковна №75А";
    expect(matchHeatingOutages([{ ...incident, addresses }], [outage])[0].status).toBe("unmatched");
  });

  it("blocks automatic links where there is another affected-only candidate in either direction", () => {
    const neighboringOutage: MunicipalMatchOutage = {
      ...outage, outageId: "municipal-2", reportId: "report-2",
      worksite: "ул. Черковна 99", affectedAddresses: ["ул. Черковна 75А"],
    };
    const ambiguousForward = matchHeatingOutages([incident], [outage, neighboringOutage])[0];
    expect(ambiguousForward.status).toBe("review");
    expect(ambiguousForward.candidates.map((candidate) => candidate.outageId)).toEqual(["municipal-1", "municipal-2"]);

    const second = { ...incident, id: "toplo-2", addresses: "ул. Черковна 75Б" };
    const ambiguousReverse = matchHeatingOutages([incident, second], [outage]);
    expect(ambiguousReverse.map((result) => result.status)).toEqual(["review", "review"]);
  });

  it("keeps the two same-time messages for the Дружба 1 outage available for review", () => {
    const district = { ...incident, name: "Част от Дружба 1", reportedStart: "2026-12-07T11:00:00Z" };
    const matched = matchHeatingOutages([
      { ...district, id: "first-provider-id", addresses: "Блок №№ 98, 126, 127 и 128." },
      { ...district, id: "second-provider-id", addresses: "Бл.98,126,127,128." },
    ], [{
      ...outage, start: "2026-12-07T11:00:00+02:00",
      worksite: "ж.к.Дружба-1,бл.127", affectedAddresses: ["ж.к. Дружба 1, бл. 98"],
    }]);
    expect(matched.map((result) => result.status)).toEqual(["review", "review"]);
  });

  it("orders candidate IDs by code unit, including distinct versions of an outage", () => {
    const results = matchHeatingOutages([incident], [
      { ...outage, outageId: "a", reportId: "a" },
      { ...outage, outageId: "a", reportId: "Z" },
      { ...outage, outageId: "Z", reportId: "a" },
    ]);
    expect(results[0].status).toBe("review");
    expect(results[0].candidates.map(({ outageId, outageReportId }) => [outageId, outageReportId]))
      .toEqual([["Z", "a"], ["a", "Z"], ["a", "a"]]);
  });

  it("leaves a partial overlap with a multi-building worksite for review", () => {
    const municipal = { ...outage, worksite: "ул. Черковна №75А и №99" };
    expect(matchHeatingOutages([incident], [municipal])[0].status).toBe("review");
  });

  it.each([
    "ул. Черковна №75А; ул. Врабча №10–12",
    "ул. Черковна №75А и ул. Врабча №10–12",
    "ул. Черковна №75А, №77–79",
    "ул. Черковна №75А\nМинно-геоложки университет",
  ])("retains the known building for review when another worksite is unparsed", (worksite) => {
    expect(matchHeatingOutages([incident], [{ ...outage, worksite, affectedAddresses: [] }])[0]).toMatchObject({
      status: "review",
      candidates: [{ matchedAddresses: ["ул. черковна 75а"] }],
    });
  });

  it("can confirm all addresses in a fully parsed multi-site worksite", () => {
    const addresses = "ул. Черковна №75А и ул. Врабча №10";
    const result = matchHeatingOutages([{ ...incident, addresses }], [{
      ...outage, worksite: "ул. Черковна №75А;\n\nул. Врабча №10;", affectedAddresses: [],
    }]);
    expect(result[0]).toMatchObject({
      status: "matched",
      candidates: [{ matchedAddresses: ["ул. врабча 10", "ул. черковна 75а"] }],
    });
  });

  it("deduplicates equivalent captures of the same provider identity", () => {
    const matchingAgain = { ...incident, addresses: "ул. Черковна №75В, №75Б, №75А" };
    const duplicateOutage = { ...outage };
    const result = matchHeatingOutages([incident, matchingAgain], [outage, duplicateOutage]);
    expect(result).toHaveLength(1);
    expect(result[0].status).toBe("matched");
    expect(result[0].candidates).toHaveLength(1);
  });

  it("does not choose between conflicting captures of the same provider identity", () => {
    const conflict = { ...incident, reportedStart: "2026-12-07T13:21:00Z" };
    const result = matchHeatingOutages([incident, conflict], [outage]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ status: "review", startAt: null });
  });

  it("does not confirm inconsistent outage kinds at the same address and time", () => {
    expect(matchHeatingOutages([{ ...incident, type: "repair" }], [outage])[0].status).toBe("review");
  });

  it("interprets the Toplo clock with the historical summer offset", () => {
    const summer = { ...incident, reportedStart: "2026-10-10T10:10:00Z" };
    const municipal = { ...outage, start: "2026-10-10T10:10:00+03:00" };
    expect(matchHeatingOutages([summer], [municipal])[0]).toMatchObject({
      status: "matched", startAt: "2026-10-10T07:10:00.000Z",
    });
  });

  it.each([
    ["2026-03-29T03:30:00Z", "2026-03-29T03:30:00+02:00"],
    ["2026-10-25T03:30:00Z", "2026-10-25T03:30:00+03:00"],
    ["2026-10-25T03:30:00Z", "2026-10-25T03:30:00+02:00"],
    ["2026-02-31T12:00:00Z", "2026-03-03T12:00:00+02:00"],
  ])("does not match an invalid or ambiguous Toplo local clock %s", (reportedStart, start) => {
    const [result] = matchHeatingOutages([{ ...incident, reportedStart }], [{ ...outage, start }]);
    expect(result).toMatchObject({ status: "unmatched", startAt: null, candidates: [] });
  });

  it.each([
    "2026-12-07T13:20:00",
    "2026-12-07T13:20:00Z",
    "2026-12-07T13:20:01+02:00",
    "2026-12-07T14:20:00+02:00",
  ])("requires an explicit, equal municipal instant for %s", (start) => {
    const [result] = matchHeatingOutages([incident], [{ ...outage, start }]);
    expect(result).toMatchObject({ status: "unmatched", candidates: [] });
  });
});
