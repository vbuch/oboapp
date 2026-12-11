import { z } from "../zod-openapi";
import { HeatingReportIdSchema, MunicipalHeatingOutageIdSchema } from "./heating-report.schema";
import { SourceIncidentSchema } from "./source-snapshot.schema";

export const ToploHeatingIncidentIdSchema = SourceIncidentSchema.shape.id.refine((value) => {
  return value.trim().length > 0;
});

export const HeatingOutageLinkCandidateSchema = z.strictObject({
  outageId: MunicipalHeatingOutageIdSchema,
  outageReportId: HeatingReportIdSchema,
  matchedAddresses: z.array(z.string().refine((value) => {
    return value.trim().length > 0;
  })),
});

export const HeatingOutageLinkSchema = z.strictObject({
  locality: z.literal("bg.sofia"),
  toploIncidentId: ToploHeatingIncidentIdSchema,
  status: z.enum(["matched", "review", "unmatched"]),
  startAt: z.iso.datetime().nullable(),
  candidates: z.array(HeatingOutageLinkCandidateSchema),
  toploObservedAt: z.iso.datetime(),
  municipalCaptureId: HeatingReportIdSchema,
  municipalObservedAt: z.iso.datetime(),
  evaluatedAt: z.iso.datetime(),
  ruleVersion: z.number().int().positive(),
}).superRefine((decision, ctx) => {
  if (
    (decision.status === "matched" && (
      decision.candidates.length !== 1 || decision.candidates[0].matchedAddresses.length === 0
    )) ||
    (decision.status === "review" && decision.candidates.length === 0) ||
    (decision.status === "unmatched" && decision.candidates.length !== 0)
  ) {
    ctx.addIssue({ code: "custom", path: ["candidates"], message: "Candidates do not support this decision status" });
  }
  const ids = new Set(decision.candidates.map((candidate) => {
    return candidate.outageReportId;
  }));
  if (ids.size !== decision.candidates.length) {
    ctx.addIssue({ code: "custom", path: ["candidates"], message: "An outage report may appear only once" });
  }
  if (
    Date.parse(decision.evaluatedAt) < Math.max(Date.parse(decision.toploObservedAt), Date.parse(decision.municipalObservedAt))
  ) {
    ctx.addIssue({ code: "custom", path: ["evaluatedAt"], message: "Evaluation precedes its source evidence" });
  }
});

export type HeatingOutageLink = z.infer<typeof HeatingOutageLinkSchema>;
export type HeatingOutageLinkCandidate = z.infer<typeof HeatingOutageLinkCandidateSchema>;
