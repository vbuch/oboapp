import { fetchMunicipalReport, type MunicipalFetch, type MunicipalSink } from "../../lib/municipal-heating";
import { logger } from "../../lib/logger";
import { dashboardFeeds, dashboardUrl, parseDashboardFeed } from "./feeds";

export async function collectDashboard(
  sink: MunicipalSink,
  fetcher: MunicipalFetch = fetch,
  afterOutageCapture?: () => Promise<void>,
): Promise<void> {
  const failures: Error[] = [];
  let outageCaptureCompleted = false;
  for (const feed of dashboardFeeds) {
    try {
      const response = await fetchMunicipalReport(dashboardUrl(feed), fetcher);
      // Overlapping runs can finish their writes in a different order than their reads.
      const sourceReadAt = new Date().toISOString();
      for (const report of parseDashboardFeed(feed, await response.json())) {
        if (report.capture) {
          report.payload.sourceReadAt = sourceReadAt;
        }
        await sink.save(report);
      }
      if (feed === "outages") {
        outageCaptureCompleted = true;
      }
    } catch (cause) {
      failures.push(new Error(`Could not collect municipal ${feed} feed`, { cause }));
    }
  }
  if (outageCaptureCompleted && afterOutageCapture) {
    try {
      await afterOutageCapture();
    } catch (cause) {
      failures.push(new Error("Could not reconcile municipal heating links", { cause }));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Municipal heating dashboard collection incomplete");
  }
}

async function reconcileCapturedOutages(): Promise<void> {
  const { getDb } = await import("../../lib/db");
  const { reconcileHeatingLinks } = await import("../../lib/heating-links/reconcile");
  const { toploIncidents, matched, review, saved } = await reconcileHeatingLinks(await getDb(), { apply: true });
  logger.info("Municipal heating links reconciled", { toploIncidents, matched, review, saved });
}

export async function crawl(dryRun = false): Promise<void> {
  const { createHeatingReportSink } = await import("../../lib/heating-reports");
  await collectDashboard(await createHeatingReportSink(dryRun), fetch, dryRun ? undefined : reconcileCapturedOutages);
}
