import { Hono } from "hono";
import { HeatingReportsQuerySchema, InvalidHeatingReportQuery, SOURCES } from "@oboapp/shared";
import { getDb } from "../lib/db";
import { getRequiredLocality, LOCALITY_ENV_ERROR_MESSAGE } from "../lib/locality";
import { apiKeyAuth } from "../middleware/api-key";
import { rateLimit } from "../middleware/rate-limit";
import { usageMetrics } from "../middleware/usage-metrics";

export const heatingReportsRoute = new Hono();

heatingReportsRoute.get("/heating-reports", apiKeyAuth, rateLimit, usageMetrics, async (c) => {
  const params = new URL(c.req.url).searchParams;
  if (new Set(params.keys()).size !== params.size) {
    return c.json({ error: "Repeated heating report filter" }, 400);
  }
  const filters = HeatingReportsQuerySchema.safeParse(Object.fromEntries(params));
  if (!filters.success) {
    return c.json({ error: "Invalid heating report filters" }, 400);
  }
  let locality: string;
  try {
    locality = getRequiredLocality();
  } catch {
    return c.json({ error: LOCALITY_ENV_ERROR_MESSAGE }, 500);
  }
  const configured = SOURCES.some((source) => {
    return source.id === filters.data.source && source.localities.includes(locality);
  });
  if (locality !== "bg.sofia" || !configured) {
    return c.json({ error: "Heating report source is not configured for this locality" }, 404);
  }
  try {
    const db = await getDb();
    const page = await db.heatingReports.list(filters.data);
    c.header("Cache-Control", "private, max-age=60");
    return c.json(page);
  } catch (error) {
    if (error instanceof InvalidHeatingReportQuery) {
      return c.json({ error: error.message }, 400);
    }
    console.error("Error reading heating reports", error);
    return c.json({ error: "Failed to fetch heating reports" }, 500);
  }
});
