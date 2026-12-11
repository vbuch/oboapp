import { parseHTML } from "linkedom";
import { validateCalendarDate } from "@oboapp/shared";

export const TOPLO_ORIGIN = "https://toplo.bg";
const months = [
  "януари", "февруари", "март", "април", "май", "юни",
  "юли", "август", "септември", "октомври", "ноември", "декември",
];
const titlePattern = /засегнатите\s+абонатни\s+станции/iu;
const outageMapCaption = /^карта\s+на\s+авариите(?=$|[\s:])/iu;
const outageMapIntro = /^към актуалната справка публикуваме и карта на авариите(?=$|[\s:])/iu;
const MAX_SLIDES = 8;

export interface BulletinImage {
  url: string;
  mapCaption?: string;
}

function calendarDate(text: string): string {
  const [day, month, year] = text.trim().toLowerCase().split(/\s+/u);
  const monthNumber = String(months.indexOf(month) + 1).padStart(2, "0");
  return validateCalendarDate(`${year}-${monthNumber}-${day.padStart(2, "0")}`);
}

function providerUrl(value: string): URL {
  const url = new URL(value, TOPLO_ORIGIN);
  if (url.origin !== TOPLO_ORIGIN || url.username || url.password) {
    throw new Error("Unexpected origin in a Toplo news link");
  }
  return url;
}

export function archiveUrl(month: string, skip: number): string {
  const [year, monthNumber] = month.split("-");
  const url = new URL("/portal.news/get", TOPLO_ORIGIN);
  url.search = new URLSearchParams({
    skip: String(skip), year, month: String(Number(monthNumber)), culture: "bg-BG",
  }).toString();
  return url.href;
}

export function readArchive(html: string) {
  const { document } = parseHTML(html);
  const entries = Array.from(document.querySelectorAll(".news"));
  const candidates = [];
  for (const entry of entries) {
    const title = entry.querySelector(".title")?.textContent ?? "";
    if (!titlePattern.test(title)) {
      continue;
    }
    const href = entry.querySelector(".read-more a[href]")?.getAttribute("href");
    const date = entry.querySelector(".date")?.textContent;
    if (!href || !date) {
      throw new Error("Incomplete bulletin entry in Toplo archive");
    }
    candidates.push({ url: providerUrl(href).href, date: calendarDate(date) });
  }
  const count = /window\.newsCount\s*=\s*(\d+)/u.exec(html)?.[1];
  if (!count) {
    throw new Error("Toplo archive did not publish its news count");
  }
  return { candidates, pageSize: entries.length, total: Number(count) };
}

function originalImage(url: string): string | null {
  const resolved = providerUrl(url);
  if (!resolved.pathname.startsWith("/media/") || !/\.(?:png|jpe?g)$/iu.test(resolved.pathname)) {
    return null;
  }
  return resolved.href;
}

function findMapCaption(image: Element): string | undefined {
  const paragraph = image.parentElement;
  if (paragraph?.tagName !== "P" || paragraph.children.length !== 1) {
    return undefined;
  }
  const after = paragraph.nextElementSibling;
  const following = after?.textContent?.trim().replace(/\s+/gu, " ");
  if (after?.tagName === "P" && following && outageMapCaption.test(following)) {
    return following;
  }
  // Some releases introduce the map before a short forecast and a blank paragraph.
  let before = paragraph.previousElementSibling;
  for (let distance = 0; distance < 3 && before?.tagName === "P"; distance++) {
    if (before.querySelector("img")) {
      break;
    }
    const text = before.textContent?.trim().replace(/\s+/gu, " ");
    if (text && outageMapIntro.test(text)) {
      return text;
    }
    before = before.previousElementSibling;
  }
  return undefined;
}

export function readBulletin(html: string) {
  const { document } = parseHTML(html);
  const article = document.querySelector("main .news-content");
  const title = article?.querySelector("h1.title")?.textContent?.trim() ?? "";
  const date = article?.querySelector(".date")?.textContent;
  if (!titlePattern.test(title) || !date) {
    throw new Error("The linked article is not a dated Toplo station bulletin");
  }
  const images = new Map<string, BulletinImage>();
  for (const image of Array.from(article?.querySelectorAll(".html-content img") ?? [])) {
    const source = image.closest("a[href]")?.getAttribute("href") ?? image.getAttribute("src");
    if (source) {
      const url = originalImage(source);
      if (!url) {
        continue;
      }
      const caption = findMapCaption(image);
      if (caption) {
        images.set(url, { url, mapCaption: caption });
      } else if (!images.has(url)) {
        images.set(url, { url });
      }
    }
  }
  if (images.size === 0 || images.size > MAX_SLIDES) {
    throw new Error("Unexpected number of images in Toplo station bulletin");
  }
  return { articleDate: calendarDate(date), images: [...images.values()] };
}
