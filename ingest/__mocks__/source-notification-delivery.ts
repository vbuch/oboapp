import { vi } from "vitest";
import type { Messaging } from "firebase-admin/messaging";
import type { OboDb } from "@oboapp/db";
import { processNotificationWork } from "@/notifications/match-and-notify";
import { createSourceStore } from "./source-contract";

/** In-memory message storage and one subscribed resident for a crawler handoff. */
export function prepareSourceNotificationDelivery(store: ReturnType<typeof createSourceStore>) {
  const savedMessages = createSourceStore();
  const findUnnotified = vi.fn();
  const updateMatch = vi.fn();
  const send = vi.fn<Messaging["send"]>().mockResolvedValue("test-delivery");
  const db = Object.assign(store.db, {
    messages: {
      ...savedMessages.sources,
      createOne: (id: string, data: Record<string, unknown>) => {
        return savedMessages.sources.setOne(id, data);
      },
      findByIds: vi.fn<OboDb["messages"]["findByIds"]>(async (ids) => {
        return [...new Set(ids)].flatMap((id) => {
          const message = savedMessages.records.get(id);
          return message ? [{ ...message, _id: id }] : [];
        });
      }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    notificationMatches: { findUnnotified, updateOne: updateMatch },
    notificationSubscriptions: {
      findByUserId: vi.fn().mockResolvedValue([
        { _id: "device", userId: "resident", token: "test-token" },
      ]),
    },
  });

  async function deliver(messageId: string) {
    findUnnotified.mockResolvedValue([{
      _id: "match-1",
      messageId,
      userId: "resident",
      interestId: "home",
      matchedAt: new Date().toISOString(),
      notified: false,
    }]);
    await processNotificationWork(db, { send } as unknown as Messaging);
  }

  return { messages: savedMessages.records, deliver, send, updateMatch };
}
