import { fetchMunicipalReport, type MunicipalFetch, type MunicipalSink } from "../../lib/municipal-heating";
import { bulletinExport, parseBulletin } from "./bulletin";

export async function collectBulletin(sink: MunicipalSink, fetcher: MunicipalFetch = fetch): Promise<void> {
  const response = await fetchMunicipalReport(bulletinExport, fetcher);
  for (const report of parseBulletin(await response.text())) {
    await sink.save(report);
  }
}

export async function crawl(dryRun = false): Promise<void> {
  const { createHeatingReportSink } = await import("../../lib/heating-reports");
  await collectBulletin(await createHeatingReportSink(dryRun));
}
