import { describe, expect, it, vi } from "vitest";
import { heatingReportId, type HeatingReportInput, type HeatingSlideCheckpoint } from "../../lib/heating-reports";
import { collectToploNews, newsLookbackDays } from "./index";
import { archiveUrl, readArchive, readBulletin } from "./news";
import { downloadSlide } from "./download";
import { slideReports, type SlideTranscription } from "./slides";

const title = "Актуална информация за засегнатите абонатни станции";
const articleUrl = "https://toplo.bg/ref_1012";
const imageUrl = new URL("/media/новини/1012as1.jpg", articleUrl).href;
const mapUrl = new URL("/media/новини/outage-map.jpg", articleUrl).href;
const mapCaption = 'Карта на авариите в ТР "София Изток" за периода от 7 до 13 декември 2026 г.';
const context = { articleUrl, imageUrl, articleDate: "2026-12-10", imageSha256: "ab".repeat(32) };
const archiveEntry = (heading: string, href: string) => `<div class="news">
  <div class="date"><div>10 </div><div>Декември 2026</div></div>
  <div class="title">${heading}</div><div class="read-more"><a href="${href}">Прочети</a></div>
</div>`;
const article = `<main><div class="news-content"><h1 class="title">${title}</h1>
  <div class="date">10 Декември 2026</div><div class="html-content">
  <a href="/media/новини/1012as1.jpg"><img src="/media/thumbnail.jpg"></a>
  </div></div></main><footer><img src="/media/ISO.jpg"></footer>`;
const footer = "След отстраняването на авариите е възстановено топлоподаването към общо 63 броя абонатни станции.\n"
  + "Приключиха ремонтните дейности по един обект от плановите ремонти и е възстановено топлоподаването към 5 броя абонатни станции.";
const restored: SlideTranscription = {
  kind: "restorations", effectiveDate: "2026-12-09", localTime: null,
  metrics: [], addresses: ["ж.к. Дружба-1, бл. 73"], transcript: footer,
};

function jpeg(version: number) {
  return new Response(new Uint8Array([255, 216, 255, version, 255, 217]), {
    headers: { "content-type": "image/jpeg" },
  });
}

function crawlFixture(articleHtml = article) {
  const checkpoints = new Map<string, HeatingSlideCheckpoint>();
  const observations = new Map<string, HeatingReportInput>();
  const sink = {
    save: vi.fn(async (report: HeatingReportInput) => {
      if (!report.capture) {
        observations.set(heatingReportId(report), report);
      }
    }),
    getSlideCheckpoint: vi.fn(async (_url: string, key: string) => {
      return checkpoints.get(key) ?? null;
    }),
    claimSlide: vi.fn(async (
      _url: string,
      key: string,
      reading: { memberIds: string[]; transcription: Record<string, unknown> },
    ): Promise<HeatingSlideCheckpoint> => {
      const current = checkpoints.get(key);
      if (current) {
        return current;
      }
      const checkpoint = { complete: false as const, ...reading };
      checkpoints.set(key, checkpoint);
      return checkpoint;
    }),
    completeSlide: vi.fn(async (_url: string, key: string) => {
      const current = checkpoints.get(key);
      if (!current) {
        throw new Error("Missing checkpoint");
      }
      checkpoints.set(key, { complete: true, memberIds: current.memberIds });
    }),
  };
  const pages = new Map([
    [archiveUrl("2026-12", 0), archiveEntry("Друго", "other") + "<script>window.newsCount=2;</script>"],
    [archiveUrl("2026-12", 1), archiveEntry(title, "ref_1012") + "<script>window.newsCount=2;</script>"],
    [articleUrl, articleHtml],
  ]);
  let imageVersion = 0;
  const fetcher = vi.fn(async (url: RequestInfo | URL) => {
    if (url === imageUrl || url === mapUrl) {
      return jpeg(imageVersion);
    }
    const body = pages.get(String(url));
    if (!body) {
      throw new Error("Unexpected URL");
    }
    return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  });
  return {
    options: { sink, fetcher, now: new Date("2026-12-11T08:00:00Z") },
    checkpoints,
    observations,
    setImageVersion(version: number) {
      imageVersion = version;
    },
  };
}

describe("Toplo bulletin source", () => {
  it("uses a seven-day scheduled window and validates a bounded override", () => {
    expect(newsLookbackDays()).toBe(7);
    expect(newsLookbackDays("31")).toBe(31);
    for (const invalid of ["0", "32", "1.5", "-3", "x"]) {
      expect(() => newsLookbackDays(invalid)).toThrow("LOOKBACK");
    }
  });

  it("recognizes bulletin entries, decodes entities and selects only the original article images", () => {
    const html = archiveEntry(title.replace("А", "&#x410;"), "ref_1012") + archiveEntry("Друго", "other")
      + "<script>window.newsCount = 15;</script>";
    expect(readArchive(html)).toEqual({
      candidates: [{ url: articleUrl, date: context.articleDate }], pageSize: 2, total: 15,
    });
    expect(readBulletin(article)).toEqual({ articleDate: context.articleDate, images: [{ url: imageUrl }] });
    expect(() => readBulletin(article.replace("/media/новини/1012as1.jpg", "https://other.bg/media/logo.jpg")))
      .toThrow("origin");
    expect(() => readArchive("<html>Unavailable</html>")).toThrow("count");
  });

  it("archives the publisher's captioned outage map without asking vision to interpret it", async () => {
    const mapHtml = `<p><img src="${mapUrl}" alt=""></p><p>${mapCaption.replace("за периода", "\nза периода")}</p>`;
    const articleWithMap = article.replace("</div></div></main>", mapHtml + "</div></div></main>");
    const { options } = crawlFixture(articleWithMap);
    const readSlide = vi.fn(async () => restored);

    await collectToploNews({ ...options, readSlide });

    expect(readSlide).toHaveBeenCalledOnce();
    const saved = options.sink.save.mock.calls.map(([report]) => report);
    const map = saved.find(({ payload }) => payload.kind === "outage-map");
    expect(map).toMatchObject({
      reportDate: context.articleDate,
      sourceUrl: articleUrl,
      payload: { caption: mapCaption, effectiveDate: null, imageUrl: mapUrl, imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    });
    expect(map?.message).toBeUndefined();
    if (!map) {
      throw new Error("Missing outage map report");
    }
    expect(saved.find(({ capture }) => capture)?.payload.memberIds).toContain(heatingReportId(map));
  });

  it("uses a preceding map introduction and stops at another image", () => {
    const intro = "Към актуалната справка публикуваме и карта на авариите за следващите дни.";
    const map = `<p><img src="${mapUrl}"></p>`;
    const articleWithMap = (paragraph: string) => article.replace("</div></div></main>",
      `<p>${intro}</p>${paragraph}<p>&nbsp;</p>${map}</div></div></main>`);
    expect(readBulletin(articleWithMap("<p>Очаквано възстановяване в петък.</p>")).images)
      .toContainEqual({ url: mapUrl, mapCaption: intro });
    expect(readBulletin(articleWithMap(`<p><img src="${imageUrl}"></p>`)).images)
      .toContainEqual({ url: mapUrl });
  });

  it("retains effective dates and totals without attributing system counts to each address", () => {
    const [summary, location] = slideReports(restored, context);
    expect(summary).toMatchObject({
      sourceUrl: articleUrl, reportDate: "2026-12-09",
      payload: { kind: "restoration-summary", articleDate: "2026-12-10", imageUrl, transcript: footer,
        extractionMethod: "model-transcription", modelId: null,
        summary: { accidentsResolved: null, stationsRestoredAfterAccidents: 63, plannedRepairsResolved: 1, stationsRestoredAfterPlannedRepairs: 5 } },
    });
    expect(summary.message).toBeUndefined();
    expect(location.message?.text).toContain("09.12.2026");
    expect(location.message?.text).toContain("автоматично разчитане");
    expect(location.message?.publishedOn).toBe("2026-12-10");
    expect(location.payload).toMatchObject({ kind: "restored-address", address: restored.addresses[0] });
    expect(location.payload).not.toHaveProperty("summary");
    const [, replacement] = slideReports(restored, { ...context, imageUrl: imageUrl + "?v=2" });
    expect(replacement.itemKey).toBe(location.itemKey);
  });

  it("ignores the live model's swapped numeric assignments and preserves ambiguous OCR", () => {
    const addresses = [
      "ул. Николай Коперник № 21, вх. А", "ж.к. Христо Смирненски, бл. 46А, вх. В",
      "ул. Антон Павлович Чехов № 10", "ж.к. Дружба-1, бл. 73", "ж.к. Надежда-3, бл. 302",
      "ж.к. Младост-3, бл. 301", "ул. Неофит Рилски № 36", "ж.к. Разсадника, бл. 13",
      "ж.к. Овча купел-2, бл. 8, вх. Б",
    ];
    const legacy = { ...restored, addresses, modelId: "test-reader", summary: {
      accidentsResolved: 9, stationsRestoredAfterAccidents: null, plannedRepairsResolved: 5, stationsRestoredAfterPlannedRepairs: 63,
    } };
    const [withoutBadge, firstAddress] = slideReports(legacy, context);
    expect(withoutBadge.payload.summary).toEqual({ accidentsResolved: null, stationsRestoredAfterAccidents: 63,
      plannedRepairsResolved: 1, stationsRestoredAfterPlannedRepairs: 5 });
    expect(firstAddress.payload).toMatchObject({ address: addresses[0], modelId: "test-reader", extractionVersion: 4 });
    const transcript = "ОТСТРАНЕНИ АВАРИИ ЗА 09.12.2026 Г.\n9 броя\nотстранени аварии\n" + footer;
    expect(slideReports({ ...legacy, transcript }, context)[0].payload.summary).toMatchObject({ accidentsResolved: 9 });
    const badgeText = "9 броя\nотстранени аварии";
    expect(slideReports({ ...legacy, badgeText }, context)[0].payload).toMatchObject({ badgeText, summary: { accidentsResolved: 9 } });
    expect(slideReports({ ...legacy, transcript, badgeText: "8 броя отстранени аварии" }, context)[0].payload.summary)
      .toMatchObject({ accidentsResolved: null });
    const ambiguous = "9 броя отстранени аварии\n" + footer + "\n" + footer;
    const [unresolved] = slideReports({ ...legacy, addresses: addresses.slice(1), transcript: ambiguous }, context);
    expect(unresolved.payload).toMatchObject({ transcript: ambiguous, summary: {
      accidentsResolved: null, stationsRestoredAfterAccidents: null, plannedRepairsResolved: null, stationsRestoredAfterPlannedRepairs: null,
    } });
  });

  it("saves status metrics without a map message and rejects guessed dates or invalid counts", () => {
    const stationSlide: SlideTranscription = {
      kind: "station-status", effectiveDate: "2026-12-10", localTime: null, addresses: [], transcript: null,
      metrics: [
        { key: "total", stations: 17985, percent: null },
        { key: "supplied", stations: 17269, percent: 96 },
        { key: "without-heating", stations: 716, percent: 4 },
      ],
    };
    const [report] = slideReports(stationSlide, context);
    expect(report.payload).toMatchObject({ kind: "station-status", localTime: null, metrics: stationSlide.metrics });
    expect(report.message).toBeUndefined();
    expect(() => slideReports({ ...stationSlide, effectiveDate: null }, context)).toThrow();
    expect(() => slideReports({ ...stationSlide, metrics: [{ key: "total", stations: -1, percent: null }] }, context))
      .toThrow();
  });

  it("preserves other legible slides as evidence and retries unreadable slides", () => {
    const raw = {
      kind: "other", effectiveDate: null, localTime: null, metrics: [], summary: null, addresses: [],
      transcript: "Работещи ремонтни екипи\nДнес работят 15 екипа.",
    };
    const [report] = slideReports(raw, context);
    expect(report).toMatchObject({
      reportDate: context.articleDate,
      payload: { kind: "other", effectiveDate: null, imageSha256: context.imageSha256, transcript: raw.transcript },
    });
    expect(report.message).toBeUndefined();
    expect(() => slideReports({ ...raw, kind: "unreadable" }, context)).toThrow();
    expect(() => slideReports({ ...raw, transcript: null }, context)).toThrow();
  });

  it("checks response type, body limit, signature and origin before a model sees the image", async () => {
    const large = new Response(new Uint8Array(4 * 1024 * 1024 + 1), { headers: { "content-type": "image/png" } });
    await expect(downloadSlide(imageUrl, vi.fn().mockResolvedValue(large))).rejects.toThrow("limit");
    const wrongImage = new Response("<html>", { headers: { "content-type": "image/jpeg" } });
    await expect(downloadSlide(imageUrl, vi.fn().mockResolvedValue(wrongImage))).rejects.toThrow("format");
    await expect(downloadSlide(imageUrl, vi.fn().mockResolvedValue(new Response("no")))).rejects.toThrow("response");
    const fetcher = vi.fn();
    await expect(downloadSlide("https://elsewhere.bg/media/img.jpg", fetcher)).rejects.toThrow("origin");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("paginates discovery, resumes an incomplete checkpoint and reads only changed slides", async () => {
    const { options: crawlOptions, checkpoints, setImageVersion } = crawlFixture();
    const { sink, fetcher } = crawlOptions;
    sink.save.mockRejectedValueOnce(new Error("storage busy"));
    const readSlide = vi.fn(async () => restored);
    const options = { ...crawlOptions, readSlide };
    await expect(collectToploNews(options)).rejects.toThrow("Could not process");
    expect(sink.claimSlide).toHaveBeenCalledOnce();
    expect([...checkpoints.values()]).toMatchObject([{ complete: false }]);
    expect(sink.completeSlide).not.toHaveBeenCalled();
    expect(sink.save).not.toHaveBeenCalledWith(expect.objectContaining({ capture: true }));
    await collectToploNews(options);
    await collectToploNews(options);
    expect(readSlide).toHaveBeenCalledOnce();
    expect(sink.save).toHaveBeenCalledTimes(5);
    expect(sink.completeSlide).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(imageUrl, { redirect: "error", signal: expect.any(AbortSignal) });
    const first = sink.save.mock.calls[1][0];
    expect(sink.save.mock.calls[4][0]).toMatchObject({
      capture: true, sourceUrl: articleUrl, reportDate: context.articleDate,
      payload: { kind: "article-capture", images: [{ imageUrl, imageSha256: first.payload.imageSha256,
        memberIds: [expect.stringMatching(/^[a-f0-9]{64}$/u), expect.stringMatching(/^[a-f0-9]{64}$/u)] }] },
    });
    setImageVersion(1);
    await collectToploNews(options);
    const corrected = sink.save.mock.calls[5][0];
    expect(corrected.itemKey).toBe(first.itemKey);
    expect(corrected.payload.imageSha256).not.toBe(first.payload.imageSha256);
    expect(checkpoints.size).toBe(2);
    expect(readSlide).toHaveBeenCalledTimes(2);
    setImageVersion(0);
    await collectToploNews(options);
    expect(sink.save.mock.lastCall?.[0].payload).toMatchObject({
      images: [{ imageSha256: first.payload.imageSha256 }],
    });
    expect(sink.save.mock.lastCall?.[0].payload.memberIds).toEqual(sink.save.mock.calls[4][0].payload.memberIds);
    expect(readSlide).toHaveBeenCalledTimes(2);
  });

  it("publishes only the winning transcription when two crawls see the same image", async () => {
    const { options, observations } = crawlFixture();
    const { sink } = options;
    const secondStarted = Promise.withResolvers<void>();
    const firstClaimed = Promise.withResolvers<void>();
    const claimSlide = sink.claimSlide.getMockImplementation();
    if (!claimSlide) {
      throw new Error("Missing checkpoint implementation");
    }
    sink.claimSlide.mockImplementationOnce(async (...args) => {
      const checkpoint = await claimSlide(...args);
      firstClaimed.resolve();
      return checkpoint;
    });
    const readFirst = vi.fn(async () => {
      await secondStarted.promise;
      return { ...restored, ignored: "omitted from the checkpoint" };
    });
    const readSecond = vi.fn(async () => {
      secondStarted.resolve();
      await firstClaimed.promise;
      return { ...restored, transcript: null, addresses: ["ул. Друг адрес № 7"] };
    });
    await Promise.all([
      collectToploNews({ ...options, readSlide: readFirst }),
      collectToploNews({ ...options, readSlide: readSecond }),
    ]);
    await collectToploNews({ ...options, readSlide: readFirst });
    expect(readFirst).toHaveBeenCalledOnce();
    expect(readSecond).toHaveBeenCalledOnce();
    expect(sink.claimSlide).toHaveBeenCalledTimes(2);
    expect(sink.claimSlide.mock.calls[0][2].transcription).not.toHaveProperty("ignored");
    const members = sink.claimSlide.mock.calls[0][2].memberIds;
    expect(sink.claimSlide.mock.calls[1][2].memberIds).not.toEqual(members);
    expect([...observations.keys()]).toEqual(members);
    expect([...observations.values()].flatMap(({ message }) => {
      return message ? [message.text] : [];
    })).toEqual([expect.stringContaining(restored.addresses[0])]);
    const captures = sink.save.mock.calls.flatMap(([report]) => {
      return report.capture ? [report.payload.memberIds] : [];
    });
    expect(captures).toEqual([members, members, members]);
  });
});
