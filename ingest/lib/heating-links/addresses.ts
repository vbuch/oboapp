export interface NumberedAddress {
  key: string;
  /** null means the entrances could not be attributed to this building. */
  entrances: string[] | null;
}

export interface WorksiteReading {
  addresses: NumberedAddress[];
  complete: boolean;
}

type StreetType = "ул" | "бул" | "пл";

const unresolvedAddress: WorksiteReading = { addresses: [], complete: false };
const streetTypes = new Map<string, StreetType>([
  ["улица", "ул"], ["ул.", "ул"],
  ["булевард", "бул"], ["бул.", "бул"],
  ["площад", "пл"], ["пл.", "пл"],
]);
const markers = /(?<![\p{L}\d])(?:(ж\s*\.?\s*к(?:\.|(?=\s))|жилищен комплекс(?=\s)|кв\.|квартал(?=\s))|(ул\.|улица(?=\s)|бул\.|булевард(?=\s)|пл\.|площад(?=\s))|(бл\.\s*(?:бл\.)?|блокове(?=\s|№)|блок(?=\s|№)))/gu;
const areaNotice = /(?<!\p{L})(?:карето|участъка|района|между|целият?\s+квартал)(?!\p{L})/u;
const numberSign = /№+\s*(?=\d)/u;
const trailingNumber = /\s+(?=\d+(?:[а-яa-z])?(?:\s*[,.;(/]|\s+(?:вх\.|вход(?=\s))|\s*$))/u;
const numberListItem = /^\s*(?:№+\s*)?(\d+)(?:([а-яa-z])(?!\p{L})|[ \t]+([абвгдеa])(?!\p{L}))?(?![\p{L}\d])/u;
const numberListSeparator = /^\s*(?:,\s*(?:и\s+)?|и\s+)\s*(?=(?:№+\s*)?\d)/u;
const rangeContinuation = /^\s*(?:[-–—]|до\s+)\s*(?=(?:№+\s*)?\d)/u;

function cleanText(text: string): string {
  return text.normalize("NFC").toLocaleLowerCase("bg-BG")
    .replaceAll(/[„“"”«»\u00A0\u202F]/gu, " ").trim();
}

function cleanName(value: string): string {
  return value.replaceAll(/[.\-]+/gu, " ").replaceAll(/\s+/gu, " ").trim()
    .replace(/^д р\s+/u, "доктор ").replace(/^(?:подп|подполк)\s+/u, "подполковник ");
}

function neighborhood(value: string): string {
  const prefix = /^(?:(?:част от|жилищен комплекс|квартал)\s+|ж\s*\.?\s*к\s*\.?\s*|кв\.\s*)/u;
  const name = cleanName(cleanText(value).replace(prefix, "").split(/[,;(]/u)[0])
    .replace(/^(дружба 2)\s+цариградски (?:к с|комплекс)$/u, "$1");
  if (!/^\p{L}[\p{L}\d ]*$/u.test(name) || /^(?:софия|тр|столична община)(?!\p{L})/u.test(name)) {
    return "";
  }
  return name;
}

function cleanSuffix(value: string): string {
  // The press and the municipality both use the same letter A in either alphabet.
  return value === "a" ? "а" : value;
}

function readBuildings(value: string): { numbers: string[]; rest: string } {
  const numbers: string[] = [];
  let rest = value;
  for (;;) {
    const item = numberListItem.exec(rest);
    if (!item) {
      return { numbers, rest };
    }
    rest = rest.slice(item[0].length);
    if (rangeContinuation.test(rest)) {
      return { numbers, rest };
    }
    if (/^\s+(?:су|оу|дг|соу|дкц|одз)(?!\p{L})/u.test(rest)) {
      return { numbers, rest };
    }
    numbers.push(item[1] + cleanSuffix(item[2] ?? item[3] ?? ""));
    const separator = numberListSeparator.exec(rest);
    if (!separator) {
      return { numbers, rest };
    }
    rest = rest.slice(separator[0].length);
  }
}

function readEntrances(tail: string, buildingCount: number): string[] | null {
  const label = /(?<!\p{L})(?:вх\.|вход(?=\s))/u.exec(tail);
  if (!label) {
    return [];
  }
  if (buildingCount !== 1) {
    return null;
  }
  const value = tail.slice(label.index + label[0].length).trim();
  const entries = value.split(/\s*(?:,|\/|\s+и\s+)\s*/u);
  if (entries.some((entry) => !/^(?:\d+|[а-яa-z])[.)]?$/u.test(entry))) {
    return null;
  }
  return [...new Set(entries.map((entry) => cleanSuffix(entry.replace(/[.)]$/u, ""))))].sort();
}

function numberedAddresses(prefix: string, value: string): WorksiteReading {
  const { numbers, rest } = readBuildings(value);
  const entrances = readEntrances(rest, numbers.length);
  const suffix = rest.trim().replace(/[.,:]+$/u, "").trim();
  const annotation = /^\([^()]+\)$|^\/[^/]+\/$/u.test(suffix);
  return {
    addresses: numbers.map((number) => ({ key: prefix + number, entrances })),
    complete: numbers.length > 0 && (suffix === "" || annotation || Boolean(entrances?.length)),
  };
}

function streetName(name: string): string {
  return cleanName(name.replace(/[,\s]+$/u, ""));
}

function numberedStreet(type: StreetType, value: string): WorksiteReading {
  const boundary = numberSign.exec(value) ?? trailingNumber.exec(value);
  if (!boundary) {
    return unresolvedAddress;
  }
  const name = streetName(value.slice(0, boundary.index));
  return name ? numberedAddresses(type + ". " + name + " ", value.slice(boundary.index)) : unresolvedAddress;
}

function clauseAddresses(clause: string, context: string): WorksiteReading {
  if (areaNotice.test(clause)) {
    return unresolvedAddress;
  }
  const parts = [...clause.matchAll(markers)];
  const addresses: NumberedAddress[] = [];
  let currentArea = context;
  let streetSeen = false;
  let complete = true;
  for (const [index, marker] of parts.entries()) {
    const following = parts[index + 1];
    const raw = clause.slice(marker.index + marker[0].length, following?.index).trim();
    const value = following ? raw.replace(/\s+и$/u, "").trimEnd() : raw;
    const type = streetTypes.get(marker[2]);
    if (type) {
      const street = numberedStreet(type, value);
      addresses.push(...street.addresses);
      complete &&= street.complete;
      streetSeen = true;
    } else if (marker[1]) {
      currentArea = neighborhood(value);
      streetSeen = false;
    } else if (streetSeen) {
      // An unqualified block after a numbered street can be part of that
      // street address or a second site. Keep the street only for review.
      complete = false;
    } else {
      const bareArea = index === 0 ? neighborhood(clause.slice(0, marker.index)) : "";
      const area = bareArea && !bareArea.startsWith("цариградски ") ? bareArea : currentArea;
      const block = area ? numberedAddresses("ж.к. " + area + ", бл. ", value) : unresolvedAddress;
      addresses.push(...block.addresses);
      complete &&= block.complete;
    }
  }
  return { addresses, complete: complete && addresses.length > 0 };
}

function clauses(value: string): string[] {
  return value.split(/[;\n\r]+/u).map((clause) => clause.trim()).filter(Boolean);
}

function exactAddressClauses(value: string) {
  const segments = clauses(cleanText(value));
  const boundary = segments.findIndex((clause) => areaNotice.test(clause));
  // A boundary list can continue after line breaks or semicolons.
  return {
    segments: boundary < 0 ? segments : segments.slice(0, boundary),
    hasBoundary: boundary >= 0,
  };
}

export function readNumberedAddresses(value: string, context = ""): NumberedAddress[] {
  const area = neighborhood(context);
  const { segments } = exactAddressClauses(value);
  return segments.flatMap((clause) => clauseAddresses(clause, area).addresses);
}

/** Some municipal worksites omit the street type while an affected label
 * supplies it. Use that municipality label to disambiguate the street name.
 */
function readUntypedStreet(clause: string, affected: readonly string[]): WorksiteReading {
  const boundary = numberSign.exec(clause);
  if (!boundary) {
    return unresolvedAddress;
  }
  const name = streetName(clause.slice(0, boundary.index));
  const types = new Set<StreetType>();
  for (const label of affected) {
    const explicit = /^(ул\.|бул\.|пл\.|улица\s|булевард\s|площад\s)\s*(.*)$/u.exec(cleanText(label));
    if (!explicit) {
      continue;
    }
    const type = streetTypes.get(explicit[1].trim());
    const labelBoundary = numberSign.exec(explicit[2]) ?? trailingNumber.exec(explicit[2]);
    if (type && streetName(explicit[2].slice(0, labelBoundary?.index)) === name) {
      types.add(type);
    }
  }
  if (types.size !== 1) {
    return unresolvedAddress;
  }
  const type = [...types][0];
  return numberedStreet(type, clause);
}

export function readWorksite(value: string, affected: readonly string[], context = ""): WorksiteReading {
  const area = neighborhood(context);
  const { segments, hasBoundary } = exactAddressClauses(value);
  const readings = segments.map((clause) => {
    const direct = clauseAddresses(clause, area);
    if (direct.addresses.length > 0 || !clause.matchAll(markers).next().done) {
      return direct;
    }
    return readUntypedStreet(clause, affected);
  });
  return {
    addresses: readings.flatMap((reading) => reading.addresses),
    complete: !hasBoundary && readings.length > 0 && readings.every((reading) => reading.complete),
  };
}
