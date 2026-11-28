import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { chromium, type LaunchOptions } from "playwright";
import { delay } from "@/lib/delay";

type CrawlerProxy = NonNullable<LaunchOptions["proxy"]>;

function parseProxy(value: string): CrawlerProxy {
  try {
    const url = new URL(value);
    const httpOrigin = /^https?:\/\//i.test(value) && url.pathname === "/" && !/[?#]/.test(value);
    if (httpOrigin && (!url.password || url.username)) {
      return {
        server: url.origin,
        username: decodeURIComponent(url.username) || undefined,
        password: decodeURIComponent(url.password) || undefined,
      };
    }
  } catch {
    // URL parsing and credential decoding can both include private input in errors.
  }
  throw new Error("CRAWLER_PROXY_URL must be an HTTP or HTTPS proxy URL with optional credentials.");
}

function fetchProxiedFeed(proxy: CrawlerProxy, url: string): Promise<string> {
  // The worker gives the provider's normal RSS reader its own fetch dispatcher.
  const worker = new Worker(join(__dirname, "crawler-proxy-feed.mjs"), {
    workerData: { proxy, url },
    execArgv: [],
  });
  const unavailable = `Could not fetch RSS feed through the configured proxy for ${url}`;
  return new Promise((resolve, reject) => {
    let result: string | { error: string } | undefined;
    worker.once("message", (message: typeof result) => {
      result = message;
    });
    worker.once("error", () => {
      reject(new Error(unavailable));
    });
    worker.once("exit", (code) => {
      if (code === 0 && typeof result === "string") {
        resolve(result);
        return;
      }
      reject(new Error(typeof result === "object" ? result.error : unavailable));
    });
  });
}

/** Read private settings at scan time so local dotenv and Cloud Run jobs can supply them. */
export function getCrawlerProxyTransport() {
  const value = process.env.CRAWLER_PROXY_URL?.trim();
  if (!value) {
    return undefined;
  }
  const proxy = parseProxy(value);
  return {
    async launchBrowser() {
      try {
        return await chromium.launch({
          headless: true,
          args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
          proxy,
        });
      } catch {
        // Chromium launch diagnostics can include its proxy command-line argument.
        throw new Error("Could not launch Chromium with the configured crawler proxy");
      }
    },
    delay() {
      return delay(2_000);
    },
    readFeed(url: string) {
      return fetchProxiedFeed(proxy, url);
    },
  };
}
