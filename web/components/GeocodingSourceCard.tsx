"use client";

import { ArrowUpRight } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import type { SourceConfig } from "@/lib/types";
import { extractHostname } from "@/lib/url-utils";

interface GeocodingSourceCardProps {
  readonly source: SourceConfig;
}

export default function GeocodingSourceCard({
  source,
}: GeocodingSourceCardProps) {
  const displayUrl = extractHostname(source.url);

  return (
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex h-full min-h-12 items-center gap-2.5 rounded-lg border border-neutral-border bg-white px-3 py-2 hover:border-primary/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      onClick={() => {
        trackEvent({
          name: "external_link_clicked",
          params: {
            url: source.url,
            location: "sources_page_geocoding",
            source_id: source.id,
            source_name: source.name,
          },
        });
      }}
    >
      <span className="min-w-0 flex-1 break-words">
        <span className="block text-base leading-5 font-semibold text-foreground">
          {source.name}
        </span>
        <span className="block text-sm leading-5 text-neutral-hover">
          {displayUrl}
        </span>
        <span className="sr-only">(отваря се в нов раздел)</span>
      </span>
      <ArrowUpRight className="size-4 shrink-0 text-neutral" aria-hidden="true" />
    </a>
  );
}
