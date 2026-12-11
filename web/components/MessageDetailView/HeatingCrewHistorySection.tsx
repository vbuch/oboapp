"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { isValidMessageId } from "@oboapp/shared";
import { mergeCrewReportDays, type MessageHeatingHistory } from "@/lib/heating-crew-history";
import HeatingCrewHistory from "./HeatingCrewHistory";

class ChangedHistory extends Error {}

function ToploCrewHistory({ id, firstPage }: Readonly<{ id: string; firstPage?: MessageHeatingHistory }>) {
  const {
    data, error, fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError, refetch,
  } = useInfiniteQuery({
    queryKey: ["message-heating-history", id],
    initialPageParam: "",
    initialData: firstPage ? { pages: [firstPage], pageParams: [""] } : undefined,
    queryFn: async ({ signal, pageParam }): Promise<MessageHeatingHistory | null> => {
      const params = new URLSearchParams({ id });
      if (pageParam) {
        params.set("cursor", pageParam);
      }
      const response = await fetch(`/api/messages/heating-history?${params}`, { signal });
      if (pageParam && response.status === 400) {
        throw new ChangedHistory();
      }
      if (!response.ok) {
        throw new Error("Failed to fetch heating history");
      }
      const result: { history: MessageHeatingHistory | null } = await response.json();
      return result.history;
    },
    getNextPageParam: (lastPage) => lastPage?.nextCursor,
    retry: false,
  });
  if (!data || data.pages.some((page) => page === null)) {
    return null;
  }
  if (isFetchNextPageError && error instanceof ChangedHistory) {
    return (
      <button type="button" className="text-sm underline underline-offset-2" onClick={() => void refetch()}>
        Данните са променени. Зареди справките отново
      </button>
    );
  }
  const days = mergeCrewReportDays(data.pages.flatMap((page) => page?.days ?? []));
  return (
    <HeatingCrewHistory days={days}>
      {hasNextPage && (
        <div className="space-y-1">
          {isFetchNextPageError && <p role="status">По-старите справки не се заредиха. Опитай отново.</p>}
          <button type="button" disabled={isFetchingNextPage}
            className="rounded-md border border-neutral-border px-3 py-2 font-medium disabled:opacity-60"
            onClick={() => void fetchNextPage()}>
            {isFetchingNextPage ? "Зареждане…" : "Покажи още справки"}
          </button>
        </div>
      )}
    </HeatingCrewHistory>
  );
}

export default function HeatingCrewHistorySection({ source, messageId, firstPage }: Readonly<{
  source?: string;
  messageId?: string;
  firstPage?: MessageHeatingHistory;
}>) {
  if (source !== "toplo-bg" || !messageId || !isValidMessageId(messageId)) {
    return null;
  }
  return <ToploCrewHistory id={messageId} firstPage={firstPage} />;
}
