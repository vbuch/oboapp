# Toplo website listing snapshots

The crawler fetches `https://toplo.bg/accidents-and-maintenance` on its existing
schedule. Every complete source listing produces a count snapshot in
`sourceSnapshots`, with `sourceType`, `locality`, `count`, `observedAt`, and a
complete `incidents` array. The count includes accidents, repairs and pressure
zones with no heating or intermittent heating.

The listing count uses distinct incident identities before geometry validation
and message deduplication. Previously saved incidents still contribute to each
new count. Incidents that disappear stop contributing to the next snapshot.
Historical source documents remain available for message ingestion.

Each incident capture retains the source identities, name, addresses, entry
type, numeric status, reported start, estimated end, and creation date.
Missing or invalid dates remain null. Names fall back to the source region or
identity when the source provides no name. Every successful crawl captures
changed fields even when the create-only source record has already been saved.
The captures are kept independently of the historical ingestion documents.

The incident API at `GET /v1/sources/toplo-bg/incidents` returns the latest
listing, or a selected Sofia day's last complete capture with `?date=YYYY-MM-DD`.
It joins entries to their first saved source records by URL for separate
baseline estimates. Legacy count-only observations remain readable by the
count APIs and produce gaps in detailed history. See the
[public API contract](../../../docs/features/public-api.md#incident-listings-and-daily-samples)
for date bounds, ordering, coverage, and gap responses. The nightly daily
records and the existing count APIs retain their compact count-only shape.

`GET /v1/sources/toplo-bg/incident-changes?date=YYYY-MM-DD` compares every
retained detailed capture from the preceding day's closing capture through the
selected day's last capture. It counts additions and removals by stable `id`,
including temporary appearances and reappearances. Failed or incomplete checks
save no capture; comparisons bridge the next complete listing and expose elapsed
gaps and unknown continuity. See the
[transition contract](../../../docs/features/public-api.md#incident-additions-and-removals)
for coverage, null totals, freshness, and the bounded history query.

Before publishing a count, the crawler checks the expected page structure and
verifies that embedded incident metadata matches the visible list. A complete
empty listing records zero. Failed requests, malformed metadata, and incomplete
listings leave the previous successful snapshot unchanged. Message processing
failures do not invalidate a successfully checked source listing.

`observedAt` is the successful page-read time, stored in UTC. Consumers should
display it in `Europe/Sofia` and retain that time when showing older data. Dry
runs validate and count the listing without writing snapshots or messages.

Each observation is retained in the database. A nightly job records one daily
closing count, and comparisons use the previous Sofia calendar day's closing
count. Counts describe the net change in listed entries. Observation history
starts with the first crawl after this feature is deployed; confirmed historical
daily counts can also be imported.

The API exposes the latest snapshot at `GET /v1/sources/toplo-bg/snapshot` with
the normal API key authentication. See
[the public API documentation](../../../docs/features/public-api.md).

Deploy the accompanying `sourceSnapshots` database index before using this
endpoint.

## Packaged Source Integration

The existing job uses `@oboapp/source-toplo-bg@0.2.1` through `runSource`.
The package puts the incident type, affected area and available restoration
time at the start of the push preview. It sends a separate Markdown version
with labelled dates and street addresses for the detail view.
The published package exposes the optional `onListing` observer in both ESM and
CommonJS builds. The observer receives the HTML and UTC check time from the
package's single HTTP request, before geometry parsing. Obo's observer validates
the complete listing, saves the snapshot, and returns its count as a nonnegative
safe integer. The package accepts empty discovery only when that verified count
is zero. Without an observer, the package keeps its existing empty-list
rejection.

The runner continues to own locality checks, historical lookups, atomic
create-only message writes, retries, and source cleanup. A snapshot write or
listing validation failure stops discovery before message persistence. A later
geometry or message failure preserves an already verified listing snapshot.
The package retains its request timeout and cancellation handling.

The listing observer is maintained in
[`oboapp/sources`](https://github.com/oboapp/sources/tree/main/packages/source-toplo-bg).
The [0.2.0 release](https://github.com/oboapp/sources/releases/tag/source-toplo-bg-v0.2.0),
prepared in [sources#44](https://github.com/oboapp/sources/pull/44), replaces the
temporary pnpm patch. The published npm archive matches the inspected GitHub
release archive, and its registry README and repository metadata are verified.
Keep the package observer and crawler contract tests when upgrading. They cover
both module formats, one request per scan, verified zero, malformed listings,
and snapshot persistence failures.

## Sofia estimate revision pilot

The pilot defaults to off. Use the [Sofia deployment toggle](../../terraform/README.md#toplo-estimate-revision-pilot)
to enable or pause it on the scheduled Toplo crawl job.

The first successful listing with the flag enabled establishes a baseline.
Later changes are recorded in `sourceRevisions` and tracked in
`sourceRevisionStates`. A verified estimate change updates the existing
message and its one-message event using the package's plain text and Markdown.
The pilot also supports notices saved in the older format. It preserves the
original raw source record and sends no revision notification. When a change
cannot be verified, the pilot keeps its evidence for review.

Observe Sofia's scheduled crawls for two days before backporting the pilot.
Use the Google Cloud logs for the `crawl-toplo` job to check for crawl or
revision failures, and confirm fresh complete snapshots and the nightly count.
When Toplo changes an eligible estimate, check that the revision state shows
`lastOutcome: applied`, then open the linked message. The history table should
show the old and new estimates as published by Toplo and capture times in Sofia
time. If Toplo publishes no eligible change during the window, continue
observing until a live projection can be verified.

## Nightly Daily Timeline

The `source-daily-counts` Cloud Run job runs at 23:00 in `Europe/Sofia`, after
the default final crawl at 22:30. It stores the latest successful observation
within that Sofia date in `sourceDailyCounts`. The source-check timestamp is
preserved. Repeated runs use the same source/locality/date identity. Missing
source observations leave a gap instead of creating a zero or copying an older
day's count.

Run from `ingest/`:

```sh
pnpm exec tsx source-daily-counts.ts
pnpm exec tsx source-daily-counts.ts --date 2026-11-09
pnpm exec tsx source-daily-counts.ts --import data/source-daily-counts/toplo-bg-2026-10-11-to-2026-11-09.json
```

Historical import files contain an array of `{sourceType, locality, date,
count, observedAt}` records. Every row is validated before writing any records.
Use confirmed source counts and preserve their original check times.
The recovered 30-day archive and its provenance are kept in
[ingest/data/source-daily-counts](../../data/source-daily-counts/README.md).

`GET /v1/sources/toplo-bg/timeline?days=90` returns the current observation,
daily history, and a comparison with the previous Sofia day. Queries support
up to 366 days per response. Daily records have no automatic expiry, so the
stored timeline can grow over time. Deploy the daily-count index alongside
the nightly job and API changes.

## API consumers

[Na Stud](https://nastud.site/) consumes the authenticated timeline and incident
endpoints. Its frontend, product specs, working instructions, and GitHub Pages
publishing workflow live in [vbuch/nastud](https://github.com/vbuch/nastud).

OboApp owns the crawler, stored snapshots, nightly counts, historical imports,
and public API contract. See [the public API documentation](../../../docs/features/public-api.md)
for the data supplied to consumers.
