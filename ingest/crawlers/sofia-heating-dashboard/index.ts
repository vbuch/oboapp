import { fetchMunicipalReport, type MunicipalFetch, type MunicipalSink } from "../../lib/municipal-heating";
import { logger } from "../../lib/logger";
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
  if (dryRun) {
    return;
  }
  try {
    const { getDb } = await import("../../lib/db");
    const { reconcileHeatingLinks } = await import("../../lib/heating-links/reconcile");
    const { toploIncidents, matched, review, saved } = await reconcileHeatingLinks(await getDb(), { apply: true });
    logger.info("Municipal heating links reconciled", { toploIncidents, matched, review, saved });
  } catch (error) {
    // The municipal publications are already captured. Retry matching after the next collection.
    logger.error("Could not reconcile municipal heating links", { error });
  }
}
