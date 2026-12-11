import { HeatingOutageLinkSchema, HeatingReportSchema, ToploHeatingIncidentIdSchema } from "@oboapp/shared";
import { z } from "../lib/zod-openapi";

export const HeatingReportsResponseSchema = z.object({
  reports: z.array(HeatingReportSchema),
  nextCursor: z.string().nullable(),
});

export const HeatingLinksQuerySchema = z.strictObject({
  incidentId: ToploHeatingIncidentIdSchema,
});

export const HeatingLinksResponseSchema = z.object({
  link: HeatingOutageLinkSchema.nullable(),
});
