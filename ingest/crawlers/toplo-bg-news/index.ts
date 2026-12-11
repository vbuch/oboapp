import { createHash } from "node:crypto";
import { getSofiaDateKey, shiftCalendarDate } from "@oboapp/shared";
import { heatingReportId, type HeatingReportInput } from "../../lib/heating-reports";
import type { SourceImage } from "../../lib/source-vision";
import { downloadHtml, downloadSlide } from "./download";
import { archiveUrl, readArchive, readBulletin } from "./news";
import { readToploSlide, slideReports, TOPLO_EXTRACTION_VERSION, type SlideTranscription } from "./slides";

interface NewsSink {
  slideMembers(articleUrl: string, fingerprint: string): Promise<string[] | null>;
  markSlide(articleUrl: string, fingerprint: string, memberIds: string[]): Promise<unknown>;
  save(report: HeatingReportInput): Promise<unknown>;
}

interface CrawlOptions {
  sink: NewsSink;
  fetcher?: typeof fetch;
  readSlide?: (image: SourceImage) => Promise<SlideTranscription>;
  now?: Date;
}

export function newsLookbackDays(value?: string): number {
  if (!value?.trim()) {
    return 7;
  }
  if (!/^(?:[1-9]|[12]\d|3[01])$/u.test(value.trim())) {
    throw new Error("TOPLO_NEWS_LOOKBACK_DAYS must be a whole number between 1 and 31");
  }
  return Number(value);
}

async function findRecentBulletins(fetcher: typeof fetch, today: string, days: number) {
  const firstDay = shiftCalendarDate(today, 1 - days);
  const articles = new Map<string, string>();
  const months = new Set<string>();
  for (let offset = 0; offset < days; offset++) {
    months.add(shiftCalendarDate(today, -offset).slice(0, 7));
  }
  for (const month of months) {
    let skip = 0;
    for (let page = 0; page < 16; page++) {
      const { candidates, pageSize, total } = readArchive(await downloadHtml(archiveUrl(month, skip), fetcher));
      for (const { url, date } of candidates) {
        if (date >= firstDay && date <= today) {
          articles.set(url, date);
        }
      }
      skip += pageSize;
      if (skip >= total) {
        break;
      }
      if (pageSize === 0 || page === 15) {
        throw new Error("Cannot finish paginating the Toplo news archive within its bounds");
      }
    }
  }
  return articles;
}

async function saveSlide(
  articleUrl: string, articleDate: string, imageUrl: string,
  options: CrawlOptions, fetcher: typeof fetch,
): Promise<{ imageUrl: string; imageSha256: string; memberIds: string[] }> {
  const image = await downloadSlide(imageUrl, fetcher);
  const imageSha256 = createHash("sha256").update(image.bytes).digest("hex");
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([TOPLO_EXTRACTION_VERSION, articleDate, imageUrl, imageSha256])).digest("hex");
  const imageReference = { imageUrl, imageSha256 };
  const cachedMembers = await options.sink.slideMembers(articleUrl, fingerprint);
  if (cachedMembers) {
    return { ...imageReference, memberIds: cachedMembers };
  }
  const transcription = await (options.readSlide ?? readToploSlide)(image);
  const reports = slideReports(transcription, { articleUrl, articleDate, imageUrl, imageSha256 });
  for (const report of reports) {
    await options.sink.save(report);
  }
  const memberIds = reports.map(heatingReportId);
  await options.sink.markSlide(articleUrl, fingerprint, memberIds);
  return { ...imageReference, memberIds };
}

export async function collectToploNews(options: CrawlOptions): Promise<void> {
  const fetcher = options.fetcher ?? fetch;
  const articles = await findRecentBulletins(
    fetcher, getSofiaDateKey(options.now ?? new Date()), newsLookbackDays(process.env.TOPLO_NEWS_LOOKBACK_DAYS),
  );
  const errors: Error[] = [];
  for (const [articleUrl, listedDate] of articles) {
    try {
      const { articleDate, images } = readBulletin(await downloadHtml(articleUrl, fetcher));
      if (listedDate !== articleDate) {
        throw new Error("Toplo archive and bulletin publication dates differ");
      }
      const observedImages = [];
      for (const imageUrl of images) {
        try {
          observedImages.push(await saveSlide(articleUrl, articleDate, imageUrl, options, fetcher));
        } catch (cause) {
          errors.push(new Error(`Could not process Toplo slide ${imageUrl}`, { cause }));
        }
      }
      if (observedImages.length === images.length) {
        await options.sink.save({
          source: "toplo-bg-news", dataset: "slides", itemKey: `${articleUrl}|capture`,
          reportDate: articleDate, sourceUrl: articleUrl, capture: true,
          payload: {
            kind: "article-capture", articleDate, images: observedImages,
            memberIds: observedImages.flatMap((image) => image.memberIds),
          },
        });
      }
    } catch (cause) {
      errors.push(new Error(`Could not process Toplo bulletin ${articleUrl}`, { cause }));
    }
  }
  if (errors.length) {
    throw new AggregateError(errors, `Could not process ${errors.length} Toplo bulletin resources: ${errors[0].message}`);
  }
}

export async function crawl(dryRun = false): Promise<void> {
  const { createHeatingReportSink } = await import("../../lib/heating-reports");
  await collectToploNews({ sink: await createHeatingReportSink(dryRun) });
}
