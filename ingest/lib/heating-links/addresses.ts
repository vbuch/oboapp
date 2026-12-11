export interface NumberedAddress {
  key: string;
  /** null means the entrances could not be attributed to this building. */
  entrances: string[] | null;
}

type StreetType = "ул" | "бул" | "пл";

const streetTypes = new Map<string, StreetType>([
  ["улица", "ул"], ["ул.", "ул"],
  ["булевард", "бул"], ["бул.", "бул"],
  ["площад", "пл"], ["пл.", "пл"],
]);
const markers = /(?<![\p{L}\d])(?:(ж\s*\.?\s*к(?:\.|(?=\s))|жилищен комплекс(?=\s)|кв\.|квартал(?=\s))|(ул\.|улица(?=\s)|бул\.|булевард(?=\s)|пл\.|площад(?=\s))|(бл\.\s*(?:бл\.)?|блокове(?=\s|№)|блок(?=\s|№)))/gu;
const areaNotice = /^(?:(?:в\s+)?(?:карето|участъка|района)|между|целият?\s+квартал)(?!\p{L})/u;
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
      return { numbers: [], rest };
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

function numberedAddresses(prefix: string, value: string): NumberedAddress[] {
  const { numbers, rest } = readBuildings(value);
  const entrances = readEntrances(rest, numbers.length);
  return numbers.map((number) => ({ key: prefix + number, entrances }));
}

function streetName(name: string): string {
  return cleanName(name.replace(/[,\s]+$/u, ""));
}

function numberedStreet(type: StreetType, value: string): NumberedAddress[] {
  const boundary = numberSign.exec(value) ?? trailingNumber.exec(value);
  if (!boundary) {
    return [];
  }
  const name = streetName(value.slice(0, boundary.index));
  return name ? numberedAddresses(type + ". " + name + " ", value.slice(boundary.index)) : [];
}

function clauseAddresses(clause: string, context: string): NumberedAddress[] {
  if (areaNotice.test(clause)) {
    return [];
  }
  const parts = [...clause.matchAll(markers)];
  const addresses: NumberedAddress[] = [];
  let currentArea = context;
  let streetSeen = false;
  for (const [index, marker] of parts.entries()) {
    const value = clause.slice(marker.index + marker[0].length, parts[index + 1]?.index).trim();
    const type = streetTypes.get(marker[2]);
    if (type) {
      addresses.push(...numberedStreet(type, value));
      streetSeen = true;
    } else if (marker[1]) {
      currentArea = neighborhood(value);
      streetSeen = false;
    } else if (marker[3] && !streetSeen) {
      const bareArea = index === 0 ? neighborhood(clause.slice(0, marker.index)) : "";
      const area = bareArea && !bareArea.startsWith("цариградски ") ? bareArea : currentArea;
      if (area) {
        addresses.push(...numberedAddresses("ж.к. " + area + ", бл. ", value));
      }
    }
  }
  return addresses;
}

export function readNumberedAddresses(value: string, context = ""): NumberedAddress[] {
  const area = neighborhood(context);
  const clean = cleanText(value);
  return areaNotice.test(clean) ? [] : clean.split(/[;\n\r]+/u).flatMap((clause) => clauseAddresses(clause.trim(), area));
}

/** Some municipal worksites omit the street type while an affected label
 * supplies it. Use that municipality label to disambiguate the street name.
 */
export function readWorksite(value: string, affected: readonly string[], context?: string): NumberedAddress[] {
  const direct = readNumberedAddresses(value, context);
  if (direct.length > 0) {
    return direct;
  }
  const clean = cleanText(value);
  const boundary = numberSign.exec(clean);
  if (!boundary) {
    return [];
  }
  const name = streetName(clean.slice(0, boundary.index));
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
    return [];
  }
  const type = [...types][0];
  return numberedStreet(type, clean);
}
