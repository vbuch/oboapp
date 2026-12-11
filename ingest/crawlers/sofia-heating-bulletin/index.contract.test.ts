import { describe, expect, it, vi } from "vitest";
import { heatingReportId } from "../../lib/heating-reports";
import { collectBulletin } from "./index";
import { bulletinExport, parseBulletin } from "./bulletin";

const latest = [
  "# **Бюлетин**",
  "[Указания за читателите](https://www.sofia.bg/guide)",
  "**11 декември 2026 г.**",
  "**Ремонт на отоплението**",
  "Очаква се да приключи ремонтът на ул. Примерна.",
  "[Доклад](https://www.sofia.bg/report)",
  "**\\_\\_\\_**",
  "Въпроси за бюджета на общината",
  "**София, 10 декември 2026 г.**",
  "Без топлоподаване са 716 станции.",
].join("\n");

describe("municipal heating bulletin", () => {
  it("saves each dated section with the document as its source and keeps references", async () => {
    const fetcher = vi.fn(async () => new Response(latest));
    const save = vi.fn();
    await collectBulletin({ save }, fetcher);
    expect(fetcher).toHaveBeenCalledWith(bulletinExport, expect.any(Object));
    expect(save).toHaveBeenCalledTimes(3);
    expect(save.mock.calls[0][0]).toMatchObject({
      source: "sofia-heating-bulletin", dataset: "bulletin-text", reportDate: "2026-12-11",
      payload: {
        headings: ["**11 декември 2026 г.**"],
        sections: [expect.stringContaining("[Доклад](https://www.sofia.bg/report)"), "Въпроси за бюджета на общината"],
      },
      messages: [{ text: expect.stringContaining("Очаква се") }],
    });
    expect(save.mock.calls[0][0].messages[0].text).not.toContain("бюджета");
    expect(save.mock.calls[1][0]).not.toHaveProperty("messages");
    const records = save.mock.calls.map(([record]) => record);
    expect(records[2]).toMatchObject({
      itemKey: "summary", reportDate: "2026-12-11", capture: true,
      payload: { preamble: expect.stringContaining("[Указания за читателите](https://www.sofia.bg/guide)"), memberIds: records.slice(0, 2).map(heatingReportId) },
    });
  });

  it("keeps unchanged articles identical across same-day additions and reordering", () => {
    const heading = "## **Актуална оперативна информация към 11 декември 2026 г.**";
    const first = "Авария на ул. Примерна.";
    const second = "Продължава ремонтът на бл. 5.";
    function reading(...articles: string[]) {
      return parseBulletin([heading, articles.join("\n---\n")].join("\n"));
    }

    const original = reading(first);
    const appended = reading(first, second);
    const reordered = reading(second, first);
    const title = "Бюлетин на кризисния щаб за топлоснабдяването, 2026-12-11";
    const firstMessage = { title, text: `${title}\n\n${first}` };
    const secondMessage = { title, text: `${title}\n\n${second}` };

    expect(original[0].messages).toEqual([firstMessage]);
    expect(appended[0].messages).toEqual([firstMessage, secondMessage]);
    expect(reordered[0].messages).toEqual([secondMessage, firstMessage]);
    for (const [day, manifest] of [original, appended, reordered]) {
      expect(day.itemKey).toBe("bulletin:2026-12-11");
      expect(manifest.payload.memberIds).toEqual([heatingReportId(day)]);
    }
    expect(appended[0].payload.sections).toEqual([`${heading}\n${first}`, second]);
    expect(reordered[0].payload.sections).toEqual([`${heading}\n${second}`, first]);
  });

  it("keeps the original day's identity when news is added or an old figure is corrected", () => {
    const old = parseBulletin(latest);
    const next = parseBulletin(latest.replace("716", "715").replace("**11 декември", "**12 декември 2026 г.**\nНов доклад.\n**11 декември"));
    expect(next[1]).toEqual(old[0]);
    expect(next[2].itemKey).toBe(old[1].itemKey);
    expect(next[2].payload).not.toEqual(old[1].payload);
  });

  it("accepts embedded dated operational reports and repeated headings", () => {
    const entries = parseBulletin([
      "София, 3 декември 2026 г.", "Оперативна информация.",
      "## **Актуална оперативна информация към 2 декември 2026 г.**", "Отстранени повреди.",
      "### **София, 2 декември 2026 г.**", "Допълнителни мерки.",
    ].join("\n"));
    expect(entries.slice(0, -1).map((entry) => entry.reportDate)).toEqual(["2026-12-03", "2026-12-02"]);
    expect(JSON.stringify(entries[1].payload)).toContain("Допълнителни мерки.");
  });

  it("does not publish a completed document reading after a dated entry fails", async () => {
    const save = vi.fn(async (record) => {
      if (record.reportDate === "2026-12-10") {
        throw new Error("Write failed");
      }
    });
    await expect(collectBulletin({ save }, async () => new Response(latest))).rejects.toThrow("Write failed");
    expect(save.mock.calls.some(([record]) => record.capture)).toBe(false);
  });

  it("rejects an error document or impossible date without creating observations", async () => {
    expect(() => parseBulletin("Sign in")).toThrow("No dated sections");
    expect(() => parseBulletin("31 ноември 2026 г.\nДоклад")).toThrow("Invalid municipal report date");
    const save = vi.fn();
    await expect(collectBulletin({ save }, async () => new Response("", { status: 503 }))).rejects.toThrow("503");
    expect(save).not.toHaveBeenCalled();
  });
});
