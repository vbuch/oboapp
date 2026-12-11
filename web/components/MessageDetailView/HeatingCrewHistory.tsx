import type { ReactNode } from "react";
import type { CrewReportDay } from "@/lib/heating-crew-history";

const dateFormatter = new Intl.DateTimeFormat("bg-BG", {
  day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});

export default function HeatingCrewHistory({ days, children }: Readonly<{
  days: CrewReportDay[];
  children?: ReactNode;
}>) {
  if (days.length === 0 && !children) {
    return null;
  }
  return (
    <section aria-label="Справки за ремонтните екипи" className="space-y-3 text-sm text-foreground">
      <h3 className="font-semibold">Справки за ремонтните екипи</h3>
      <p className="text-neutral">
        Данните са от дневните справки на Столична община. OboApp предполага връзка
        с този сигнал по адреса и началния час на аварията.
      </p>
      {days.map(({ reportDate, entries }) => (
        <div key={reportDate} className="space-y-2 border-l-2 border-neutral-border pl-3">
          <h4 className="font-medium">
            Справка от <time dateTime={reportDate}>{dateFormatter.format(new Date(reportDate))}</time>
          </h4>
          <ul className="space-y-2">
            {entries.map(({ id, work, location, equipment }) => (
              <li key={id} className="space-y-1 break-words rounded-md bg-neutral-light px-3 py-2">
                {work && <p><span className="font-medium">Дейност</span> · {work}</p>}
                {location && <p><span className="font-medium">Обект</span> · {location}</p>}
                {equipment && <p><span className="font-medium">Техника</span> · {equipment}</p>}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {children}
      <a href="https://toplo.sofia.bg/data/teams.json" className="inline-block underline underline-offset-2">
        Последна справка на Столична община (JSON)
      </a>
    </section>
  );
}
