import { z } from "../zod-openapi";

export const HeatingReportSourceSchema = z.enum([
  "toplo-bg-news",
  "sofia-heating-bulletin",
  "sofia-heating-dashboard",
]);
export const HeatingReportDatasetSchema = z.enum([
  "slides", "bulletin-text", "station-series", "outages", "teams", "zones", "schools",
]);

export type HeatingReportSource = z.infer<typeof HeatingReportSourceSchema>;
export type HeatingReportDataset = z.infer<typeof HeatingReportDatasetSchema>;

const datasetSources: Record<HeatingReportDataset, HeatingReportSource> = {
  slides: "toplo-bg-news",
  "bulletin-text": "sofia-heating-bulletin",
  "station-series": "sofia-heating-dashboard",
  outages: "sofia-heating-dashboard",
  teams: "sofia-heating-dashboard",
  zones: "sofia-heating-dashboard",
  schools: "sofia-heating-dashboard",
};

export function heatingReportSourceMatchesDataset(
  source: HeatingReportSource,
  dataset?: HeatingReportDataset,
): boolean {
  return dataset === undefined || source === datasetSources[dataset];
}

export const HeatingReportDateSchema = z.iso.date().refine((date) => {
  return !date.startsWith("0000-");
});
export const HeatingReportIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const MunicipalHeatingOutageIdSchema = z.string().min(1).max(512)
  .regex(/^[^\p{Cc}]+$/u).refine((value) => {
    return value.trim() === value;
  });

export const HeatingReportsQuerySchema = z.strictObject({
  source: HeatingReportSourceSchema,
  dataset: HeatingReportDatasetSchema.optional(),
  reportDate: HeatingReportDateSchema.optional(),
  outageId: MunicipalHeatingOutageIdSchema.optional().openapi({
    description: "Exact publisher outage ID for the municipal outages or teams dataset.",
  }),
  limit: z.coerce.number<number>().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
  id: HeatingReportIdSchema.optional(),
}).refine((filters) => {
  const isMunicipalOutageDataset = filters.source === "sofia-heating-dashboard"
    && (filters.dataset === "outages" || filters.dataset === "teams");
  return heatingReportSourceMatchesDataset(filters.source, filters.dataset)
    && !(filters.id && filters.cursor)
    && (!filters.outageId || isMunicipalOutageDataset);
});

export type HeatingReportFilters = z.input<typeof HeatingReportsQuerySchema>;
export class InvalidHeatingReportQuery extends Error {}

export const HeatingReportSchema = z.object({
  id: HeatingReportIdSchema,
  source: HeatingReportSourceSchema,
  dataset: HeatingReportDatasetSchema,
  itemKey: z.string().min(1).max(2048),
  reportDate: HeatingReportDateSchema,
  sourceUrl: z.httpUrl().max(8192),
  observedAt: z.iso.datetime({ offset: true }),
  payload: z.record(z.string(), z.json()).openapi({
    type: "object",
    additionalProperties: true,
    description: "Public evidence from this dataset, preserving its original values and units.",
  }),
}).refine((report) => {
  return heatingReportSourceMatchesDataset(report.source, report.dataset);
}, { message: "Dataset does not belong to this source", path: ["dataset"] });

export function canonicalHeatingJson(value: Record<string, unknown>): string {
  return JSON.stringify(value, (_key: string, part: unknown) => {
    if (part === null || typeof part !== "object" || Array.isArray(part)) {
      return part;
    }
    const fields = Object.entries(part).sort(([left], [right]) => {
      if (left === right) {
        return 0;
      }
      return left < right ? -1 : 1;
    });
    return Object.fromEntries(fields);
  });
}

export type HeatingReport = z.infer<typeof HeatingReportSchema>;
