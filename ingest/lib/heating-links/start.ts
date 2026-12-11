import { z } from "zod";

const publisherClock = z.iso.datetime();
const explicitOffset = z.iso.datetime({ offset: true });
const oneDayMs = 24 * 60 * 60 * 1000;
const sofiaOffset = new Intl.DateTimeFormat("en", {
  timeZone: "Europe/Sofia",
  timeZoneName: "longOffset",
});

function parsedInstant(value: string): number | null {
  // JavaScript Date would silently discard any additional fractional precision.
  if (/\.\d{4}/u.test(value)) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function sofiaOffsetAt(timestamp: number): number | null {
  const zone = sofiaOffset.formatToParts(timestamp).find((part) => part.type === "timeZoneName")?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(zone ?? "");
  if (!match) {
    return null;
  }
  const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? "0");
  return (match[1] === "-" ? -seconds : seconds) * 1000;
}

/** Toplo labels its Sofia wall clock with Z, including during summer time. */
export function toploStartInstant(start: string | null): number | null {
  if (!publisherClock.safeParse(start).success || start === null) {
    return null;
  }
  const wall = parsedInstant(start);
  if (wall === null) {
    return null;
  }
  const offsets = new Set([sofiaOffsetAt(wall - oneDayMs), sofiaOffsetAt(wall + oneDayMs)]);
  const possible: number[] = [];
  for (const offset of offsets) {
    if (offset !== null && sofiaOffsetAt(wall - offset) === offset) {
      possible.push(wall - offset);
    }
  }
  // In a DST gap the wall clock never occurred. In a fold it occurred twice.
  return possible.length === 1 ? possible[0] : null;
}

export function municipalStartInstant(start: string): number | null {
  return explicitOffset.safeParse(start).success ? parsedInstant(start) : null;
}
