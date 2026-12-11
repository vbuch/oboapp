import type { Metadata } from "next";
import Link from "next/link";
import { getCurrentLocalitySources } from "@/lib/source-utils";
import geocodingSources from "@/lib/geocoding-sources";
import { hasReportPagesEnabled } from "@/lib/report-pages";
import SourceCard from "@/components/SourceCard";
import GeocodingSourceCard from "@/components/GeocodingSourceCard";
import { APP_NAME } from "@/lib/pwa-metadata";

export const metadata: Metadata = {
  title: `Източници - ${APP_NAME}`,
  description: "Източници на данни за събития и уведомления",
};

export default function SourcesPage() {
  const sources = getCurrentLocalitySources();

  return (
    <div className="min-h-screen bg-neutral-light">
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
        <div className="mb-4">
          <Link
            href="/"
            className="text-primary hover:text-primary-hover inline-flex items-center gap-2"
          >
            <span aria-hidden="true">←</span>
            <span>Начало</span>
          </Link>
        </div>

        <h1 className="mb-4 text-3xl font-bold text-foreground">
          Източници на данни
        </h1>

        <ul role="list" className="grid grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-3">
          {sources.map((source) => (
            <li key={source.id} className="min-w-0">
              <SourceCard source={source} />
            </li>
          ))}
        </ul>

        <h2 className="mt-8 mb-2 text-xl font-semibold text-foreground">
          Геокодиране
        </h2>
        {hasReportPagesEnabled() && (
          <p className="mb-3 text-sm">
            <Link
              href="/geocode-cache"
              className="text-link hover:text-link-hover hover:underline"
            >
              Преглед на кеша →
            </Link>
          </p>
        )}

        <ul role="list" className="grid grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-3">
          {geocodingSources.map((source) => (
            <li key={source.id} className="min-w-0">
              <GeocodingSourceCard source={source} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
