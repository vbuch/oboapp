// These expressions recognize the labels and sentences on the December 10 bulletin.
// Keep unrecognized wording in the transcript. Other reports may use different labels.
const repairedBadge = /(?:^|\s)(\d{1,6})\s+броя\s+отстранени аварии(?=[\s.!]|$)/giu;
const accidentStations = /(?:^|[.!?\n])\s*след отстраняването на авариите е възстановено топлоподаването към общо (\d{1,6}) броя абонатни станции(?=[.!?\n]|$)/giu;
const plannedStations = /(?:^|[.!?\n])\s*приключиха ремонтните дейности по (един|\d{1,6}) (?:обект|обекта) от плановите ремонти и е възстановено топлоподаването към (\d{1,6}) броя абонатни станции(?=[.!?\n]|$)/giu;

function singleMatch(text: string, pattern: RegExp): RegExpMatchArray | undefined {
  const matches = Array.from(text.matchAll(pattern));
  return matches.length === 1 ? matches[0] : undefined;
}

export function extractRestorationSummary(transcript: string, distinctAddressCount: number, badgeText?: string | null) {
  const text = transcript.trim().replaceAll(/[^\S\n]+/gu, " ");
  const badge = singleMatch(badgeText ?? text, repairedBadge);
  const inTranscript = singleMatch(text, repairedBadge);
  const stations = singleMatch(text, accidentStations);
  const planned = singleMatch(text, plannedStations);
  const badgeCount = badge && (!inTranscript || badge[1] === inTranscript[1]) ? Number(badge[1]) : null;
  const plannedCount = planned?.[1] === "един" ? 1 : Number(planned?.[1]);
  return {
    accidentsResolved: badgeCount === distinctAddressCount ? badgeCount : null,
    stationsRestoredAfterAccidents: stations ? Number(stations[1]) : null,
    plannedRepairsResolved: planned ? plannedCount : null,
    stationsRestoredAfterPlannedRepairs: planned ? Number(planned[2]) : null,
  };
}
