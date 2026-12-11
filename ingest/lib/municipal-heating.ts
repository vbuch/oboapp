import { heatingReportId, type HeatingReportInput } from "./heating-reports";

export type MunicipalSink = { save(report: HeatingReportInput): Promise<unknown> };
export type MunicipalFetch = typeof fetch;

/** Callers persist this sequence in order. A manifest completes a reading
 * only after every immutable row it references has been saved successfully.
 */
export function completeMunicipalReports(
  members: HeatingReportInput[],
  summary: HeatingReportInput,
): HeatingReportInput[] {
  return [
    ...members,
    {
      ...summary,
      capture: true,
      payload: {
        ...summary.payload,
        memberIds: members.map(heatingReportId),
      },
    },
  ];
}

/** JSON dates describe the publisher's Sofia reporting day. Keep the original timestamp in the payload. */
export function reportDay(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(value)) {
    throw new Error("Missing municipal report date");
  }
  const day = value.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new Error(`Invalid municipal report date: ${day}`);
  }
  return day;
}

export async function fetchMunicipalReport(url: string, fetcher: MunicipalFetch): Promise<Response> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Municipal report request failed (${response.status}): ${url}`);
  }
  return response;
}
