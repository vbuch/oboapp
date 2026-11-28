#!/usr/bin/env node

import dotenv from "dotenv";
import { resolve } from "node:path";
import { createSource, createSourceWithDependencies } from "@oboapp/source-rayon-pancharevo-bg";
import { metadata } from "@oboapp/source-rayon-pancharevo-bg/metadata";
import { createSourceCrawler } from "@/sources/create-source-crawler";
import { getCrawlerProxyTransport } from "@/sources/crawler-proxy";
import { logger } from "@/lib/logger";

dotenv.config({ path: resolve(process.cwd(), ".env.local") });

export const crawl = createSourceCrawler(metadata, (context) => {
  const transport = getCrawlerProxyTransport();
  if (transport) {
    return createSourceWithDependencies(transport);
  }
  return createSource(context);
});

if (require.main === module) {
  crawl().catch((error) => {
    logger.error("Fatal error", {
      sourceType: metadata.id,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });
}
