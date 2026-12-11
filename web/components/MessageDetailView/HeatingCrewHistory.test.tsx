import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MessageHeatingHistory } from "@/lib/heating-crew-history";
import HeatingCrewHistory from "./HeatingCrewHistory";
import HeatingCrewHistorySection from "./HeatingCrewHistorySection";

function show(firstPage: MessageHeatingHistory) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })}>
      <HeatingCrewHistorySection source="toplo-bg" messageId="aB3xYz12" firstPage={firstPage} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HeatingCrewHistory", () => {
  it("labels the archived publication, its publisher, and the basis of the link", () => {
    render(<HeatingCrewHistory days={[{
        reportDate: "2026-12-10",
        entries: [{ id: "A", work: "Оглед", location: null, equipment: "<img src=x>" }],
      }]} />);

    const section = screen.getByRole("region", { name: "Справки за ремонтните екипи" });
    expect(within(section).getByRole("heading", { name: /Справка от 10 декември 2026/ })).toBeVisible();
    expect(section.querySelector("time")).toHaveAttribute("datetime", "2026-12-10");
    expect(section).toHaveTextContent("дневните справки на Столична община");
    expect(section).toHaveTextContent("предполага връзка");
    expect(section).toHaveTextContent("адреса и началния час");
    expect(section).toHaveTextContent("<img src=x>");
    expect(section.querySelector("img")).toBeNull();
    expect(within(section).queryByText("Обект")).not.toBeInTheDocument();
    expect(within(section).getByRole("link")).toHaveAttribute("href", "https://toplo.sofia.bg/data/teams.json");
  });

  it("leaves absent crew information out of the message", () => {
    render(<HeatingCrewHistory days={[]} />);
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("merges split dates by immutable row ID and keeps separate crews with identical descriptions", async () => {
    const user = userEvent.setup();
    const entry = { id: "day1", work: "Проверка", location: "ул. Шипка", equipment: null };
    const fetch = vi.fn().mockResolvedValue(Response.json({ history: {
      days: [
        { reportDate: "2026-12-10", entries: [entry, { ...entry, id: "separate-crew" }] },
        { reportDate: "2026-12-09", entries: [{ ...entry, id: "older" }] },
      ],
      nextCursor: null,
    } }));
    vi.stubGlobal("fetch", fetch);
    show({ days: [{ reportDate: "2026-12-10", entries: [entry] }], nextCursor: "next" });
    expect(fetch).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Покажи още справки" }));
    await screen.findByRole("heading", { name: /Справка от 9 декември 2026/ });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/messages/heating-history?id=aB3xYz12&cursor=next", expect.anything());
    expect(screen.getAllByRole("list")).toHaveLength(2);
    expect(within(screen.getAllByRole("list")[0]).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("hides older cached history if the match has been revoked between requests", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ history: null })));
    show({ days: [{ reportDate: "2026-12-10", entries: [
      { id: "first", work: "Оглед", location: null, equipment: null },
    ] }], nextCursor: "next" });
    await user.click(screen.getByRole("button", { name: "Покажи още справки" }));
    await vi.waitFor(() => {
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
    });
  });

  it("offers a fresh lookup when a cursor belongs to a previous match", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ history: {
        days: [{ reportDate: "2026-12-09", entries: [{ id: "new", work: "Нов обект", location: null, equipment: null }] }],
        nextCursor: null,
      } }));
    vi.stubGlobal("fetch", fetch);
    show({ days: [{ reportDate: "2026-12-10", entries: [
      { id: "old", work: "Стар обект", location: null, equipment: null },
    ] }], nextCursor: "stale" });
    await user.click(screen.getByRole("button", { name: "Покажи още справки" }));
    await user.click(await screen.findByRole("button", { name: /Зареди справките отново/ }));
    expect(await screen.findByText(/Нов обект/)).toBeVisible();
    expect(screen.queryByText(/Стар обект/)).not.toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith("/api/messages/heating-history?id=aB3xYz12", expect.anything());
  });
});
