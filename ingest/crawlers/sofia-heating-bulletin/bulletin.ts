import type { HeatingReportInput } from "../../lib/heating-reports";
import { completeMunicipalReports, reportDay } from "../../lib/municipal-heating";

export const bulletinUrl = "https://docs.google.com/document/d/1kfd4GpdjPgacbEr-sg6Bdlqs9FXftGWw";
// Google's public Markdown export preserves the municipality's section titles,
// links to full articles and attachments, without opening the interactive editor.
export const bulletinExport = `${bulletinUrl}/export?format=md`;

const months = [
  "януари", "февруари", "март", "април", "май", "юни",
  "юли", "август", "септември", "октомври", "ноември", "декември",
];
const dateHeading = /^(?:София,\s*|Актуална оперативна информация към\s+)?(\d{1,2})\s+([а-я]+)\s+(\d{4})\s+г\.?$/iu;
const divider = /^[-_\u2013\u2014]+$/u;
const namedPlace = /(?:ул\.|бул\.|ж\.\s*к\.|бл\.|блок\s+\d|\d+\.?\s+(?:СУ|ОУ|ДГ|СОУ)(?!\p{L}))/iu;
const heatingWork = /(?:топлоподаван|топлоснабд|отоплен|авари|ремонт|без парно)/iu;

function plainLine(markdown: string): string {
  return markdown
    .replace(/\[([^\]\n]*)\]\([^\n)]*\)/gu, "$1")
    .replace(/\\([\\*_#.>:-])/gu, "$1")
    .replaceAll("*", "")
    .replace(/^#{1,6}\s+/u, "")
    .trim();
}

function headingDate(line: string): string | undefined {
  const match = dateHeading.exec(line);
  if (!match) {
    return undefined;
  }
  const month = months.indexOf(match[2].toLowerCase()) + 1;
  return reportDay(`${match[3]}-${String(month).padStart(2, "0")}-${match[1].padStart(2, "0")}`);
}

// Each dated section is independently mutable. Its identity survives edits to
// titles, corrections to a number, and insertion of articles earlier in the Doc.
interface DaySection {
  headings: string[];
  lines: string[];
}

function datedSections(markdown: string) {
  const sections = new Map<string, DaySection>();
  const preamble: string[] = [];
  let current: DaySection | undefined;
  for (const raw of markdown.split(/\r?\n/u)) {
    const line = raw.trimEnd();
    const normalized = plainLine(line);
    const date = headingDate(normalized);
    if (date) {
      current = sections.get(date) ?? { headings: [], lines: [] };
      sections.set(date, current);
      current.headings.push(line);
      if (normalized.startsWith("Актуална")) {
        current.lines.push(line);
      }
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { sections, preamble: preamble.join("\n").trim() };
}

function articles(lines: string[]): string[] {
  const result: string[] = [];
  let article: string[] = [];
  for (const line of lines) {
    if (divider.test(plainLine(line))) {
      result.push(article.join("\n").trim());
      article = [];
    } else {
      article.push(line);
    }
  }
  result.push(article.join("\n").trim());
  return result.filter(Boolean);
}

function articleBody(section: string): string {
  // The day heading belongs to the report even if a different article moves first.
  return section.split("\n")
    .map(plainLine)
    .filter((line) => !dateHeading.test(line))
    .join("\n")
    .trim();
}

function report(date: string, day: DaySection): HeatingReportInput {
  const sections = articles(day.lines);
  if (sections.length === 0) {
    throw new Error(`Empty municipal bulletin section: ${date}`);
  }
  const title = `Бюлетин на кризисния щаб за топлоснабдяването, ${date}`;
  // Keep the entire selected article, including its qualifiers and forecasts.
  // Only articles with a concrete named place are candidates for the map.
  const messages = sections.map(articleBody)
    .filter((text) => namedPlace.test(text) && heatingWork.test(text))
    .map((text) => ({ title, text: `${title}\n\n${text}` }));
  return {
    source: "sofia-heating-bulletin",
    dataset: "bulletin-text",
    reportDate: date,
    itemKey: `bulletin:${date}`,
    sourceUrl: `${bulletinUrl}/edit`,
    payload: { headings: day.headings, sections },
    ...(messages.length > 0 && { messages }),
  };
}

export function parseBulletin(markdown: string): HeatingReportInput[] {
  const { sections, preamble } = datedSections(markdown);
  if (sections.size === 0) {
    throw new Error("No dated sections found in the municipal heating bulletin");
  }
  const members = Array.from(sections, ([date, day]) => report(date, day));
  // The introduction has no date of its own. Associate the document reading
  // with the latest published section and preserve the publisher's date order.
  return completeMunicipalReports(members, {
    source: "sofia-heating-bulletin",
    dataset: "bulletin-text",
    itemKey: "summary",
    reportDate: [...sections.keys()].sort().reverse()[0],
    sourceUrl: `${bulletinUrl}/edit`,
    payload: { preamble },
  });
}
