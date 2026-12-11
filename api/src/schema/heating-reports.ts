import { HeatingReportSchema } from "@oboapp/shared";
import { z } from "../lib/zod-openapi";

export const HeatingReportsResponseSchema = z.object({
  reports: z.array(HeatingReportSchema),
  nextCursor: z.string().nullable(),
});
