export interface CrewEntry {
  id: string;
  work: string | null;
  location: string | null;
  equipment: string | null;
}

export interface CrewReportDay {
  reportDate: string;
  entries: CrewEntry[];
}

export interface MessageHeatingHistory {
  days: CrewReportDay[];
  nextCursor: string | null;
}

// A publication day may span pages. Two crews can have identical descriptions.
export function mergeCrewReportDays(parts: readonly CrewReportDay[]): CrewReportDay[] {
  const days = new Map<string, CrewReportDay>();
  const seen = new Set<string>();
  for (const { reportDate, entries } of parts) {
    for (const entry of entries) {
      const { work, location, equipment } = entry;
      const key = JSON.stringify([reportDate, entry.id]);
      if ((!work && !location && !equipment) || seen.has(key)) {
        continue;
      }
      seen.add(key);
      const day = days.get(reportDate) ?? { reportDate, entries: [] };
      day.entries.push(entry);
      days.set(reportDate, day);
    }
  }
  return [...days.values()];
}
