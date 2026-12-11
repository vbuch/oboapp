"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { ChevronRight, FileText } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import type { SourceConfig } from "@/lib/types";

interface SourceCardProps {
  readonly source: SourceConfig;
}

export default function SourceCard({ source }: SourceCardProps) {
  const [logoError, setLogoError] = useState(false);
  const logoPath = `/sources/${source.id}.png`;

  return (
    <Link
      href={`/sources/${source.id}`}
      className="flex h-full min-h-14 items-center gap-2.5 rounded-lg border border-neutral-border bg-white px-3 py-2.5 hover:border-primary/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      onClick={() => {
        trackEvent({
          name: "source_card_clicked",
          params: {
            source_id: source.id,
            source_name: source.name,
            location: "sources_page",
          },
        });
      }}
    >
      {logoError ? (
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-neutral-light text-neutral">
          <FileText size={20} aria-hidden="true" />
        </span>
      ) : (
        <Image
          src={logoPath}
          alt=""
          width={40}
          height={40}
          className="size-10 shrink-0 rounded-md object-contain"
          onError={() => {
            setLogoError(true);
          }}
        />
      )}
      <span className="min-w-0 flex-1 break-words text-base leading-5 font-semibold text-foreground">
        {source.name}
      </span>
      <ChevronRight className="size-4 shrink-0 text-neutral" aria-hidden="true" />
    </Link>
  );
}
