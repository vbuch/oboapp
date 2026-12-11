import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getSofiaDateKey, shiftCalendarDate } from "@oboapp/shared";
import { heatingReportId, type HeatingReportInput, type HeatingSlideCheckpoint } from "../../lib/heating-reports";
import type { SourceImage } from "../../lib/source-vision";
import { downloadHtml, downloadSlide } from "./download";
import { archiveUrl, readArchive, readBulletin, type BulletinImage } from "./news";
import {
  normalizeSlideTranscription,
  readToploSlide,
  slideReports,
  TOPLO_EXTRACTION_VERSION,
  type SlideTranscription,
} from "./slides";

interface NewsSink {
  getSlideCheckpoint(articleUrl: string, fingerprint: string): Promise<HeatingSlideCheckpoint | null>;
  claimSlide(
    articleUrl: string,
    fingerprint: string,
    reading: { memberIds: string[]; transcription: Record<string, unknown> },
  ): Promise<HeatingSlideCheckpoint>;
  completeSlide(articleUrl: string, fingerprint: string): Promise<unknown>;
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

async function saveArticleImage(
  articleUrl: string, articleDate: string, { url: imageUrl, mapCaption }: BulletinImage,
  options: CrawlOptions, fetcher: typeof fetch,
): Promise<{ imageUrl: string; imageSha256: string; memberIds: string[] }> {
  const image = await downloadSlide(imageUrl, fetcher);
  const imageSha256 = createHash("sha256").update(image.bytes).digest("hex");
  const { sink } = options;
  if (mapCaption) {
    const report: HeatingReportInput = {
      source: "toplo-bg-news",
      dataset: "slides",
      itemKey: `${articleUrl}|${imageUrl}|outage-map`,
      reportDate: articleDate,
      sourceUrl: articleUrl,
      payload: {
        kind: "outage-map", articleDate, effectiveDate: null, imageUrl, imageSha256, caption: mapCaption,
      },
    };
    await sink.save(report);
    return { imageUrl, imageSha256, memberIds: [heatingReportId(report)] };
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([TOPLO_EXTRACTION_VERSION, articleDate, imageUrl, imageSha256])).digest("hex");
  const context = { articleUrl, articleDate, imageUrl, imageSha256 };
  let checkpoint = await sink.getSlideCheckpoint(articleUrl, fingerprint);
  if (!checkpoint) {
    const raw = await (options.readSlide ?? readToploSlide)(image);
    const transcription = normalizeSlideTranscription(raw);
    const memberIds = slideReports(transcription, context).map(heatingReportId);
    checkpoint = await sink.claimSlide(articleUrl, fingerprint, { memberIds, transcription });
  }
  if (!checkpoint.complete) {
    // Both an overlapping crawl and a retry continue with the stored transcription.
    const reports = slideReports(checkpoint.transcription, context);
    if (!isDeepStrictEqual(reports.map(heatingReportId), checkpoint.memberIds)) {
      throw new Error("Toplo slide checkpoint members do not match its transcription");
    }
    for (const report of reports) {
      await sink.save(report);
    }
    await sink.completeSlide(articleUrl, fingerprint);
  }
  return { imageUrl, imageSha256, memberIds: checkpoint.memberIds };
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
      for (const image of images) {
        try {
          observedImages.push(await saveArticleImage(articleUrl, articleDate, image, options, fetcher));
        } catch (cause) {
          errors.push(new Error(`Could not process Toplo image ${image.url}`, { cause }));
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
