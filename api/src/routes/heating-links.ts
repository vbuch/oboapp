import { Hono } from "hono";
import { getDb } from "../lib/db";
import { getRequiredLocality, LOCALITY_ENV_ERROR_MESSAGE } from "../lib/locality";
import { apiKeyAuth } from "../middleware/api-key";
import { rateLimit } from "../middleware/rate-limit";
import { usageMetrics } from "../middleware/usage-metrics";
import { HeatingLinksQuerySchema } from "../schema/heating-reports";

export const heatingLinksRoute = new Hono();

heatingLinksRoute.get("/heating-links", apiKeyAuth, rateLimit, usageMetrics, async (c) => {
  const params = new URL(c.req.url).searchParams;
  const filters = HeatingLinksQuerySchema.safeParse(Object.fromEntries(params));
  if (params.size !== 1 || !filters.success) {
    return c.json({ error: "Provide exactly one Toplo incidentId" }, 400);
  }
  let locality: string;
  try {
    locality = getRequiredLocality();
  } catch {
    return c.json({ error: LOCALITY_ENV_ERROR_MESSAGE }, 500);
  }
  if (locality !== "bg.sofia") {
    return c.json({ error: "Heating outage links are unavailable for this locality" }, 404);
  }
  const db = await getDb();
  const link = await db.heatingOutageLinks.findLatestForToplo(filters.data.incidentId, locality);
  c.header("Cache-Control", "private, max-age=60");
  return c.json({ link });
});
