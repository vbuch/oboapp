import { fetchMunicipalReport, type MunicipalFetch, type MunicipalSink } from "../../lib/municipal-heating";
import { dashboardFeeds, dashboardUrl, parseDashboardFeed } from "./feeds";

export async function collectDashboard(sink: MunicipalSink, fetcher: MunicipalFetch = fetch): Promise<void> {
  const failures: Error[] = [];
  for (const feed of dashboardFeeds) {
    try {
      const response = await fetchMunicipalReport(dashboardUrl(feed), fetcher);
      for (const report of parseDashboardFeed(feed, await response.json())) {
        await sink.save(report);
      }
    } catch (cause) {
      failures.push(new Error(`Could not collect municipal ${feed} feed`, { cause }));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Municipal heating dashboard collection incomplete");
  }
}

export async function crawl(dryRun = false): Promise<void> {
  const { createHeatingReportSink } = await import("../../lib/heating-reports");
  await collectDashboard(await createHeatingReportSink(dryRun));
}
