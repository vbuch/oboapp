import { NextResponse } from "next/server";
import { captureException } from "@sentry/nextjs";
import { InvalidHeatingReportQuery, isValidMessageId } from "@oboapp/shared";
import { getDb } from "@/lib/db";
import { getMessageHeatingHistory, parseHeatingHistoryCursor } from "@/lib/message-heating-history";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  if (!id || !isValidMessageId(id)) {
    return NextResponse.json({ error: "Invalid message id" }, { status: 400 });
  }
  const rawCursor = params.get("cursor");
  const cursor = rawCursor === null ? undefined : parseHeatingHistoryCursor(rawCursor);
  if (cursor === null) {
    return NextResponse.json({ error: "Invalid history cursor" }, { status: 400 });
  }
  try {
    const db = await getDb();
    const message = await db.messages.findById(id);
    if (!message) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }
    const history = await getMessageHeatingHistory(db, message, cursor);
    return NextResponse.json({ history });
  } catch (error) {
    if (error instanceof InvalidHeatingReportQuery) {
      return NextResponse.json({ error: "Invalid history cursor" }, { status: 400 });
    }
    captureException(error);
    return NextResponse.json({ error: "Failed to fetch heating history" }, { status: 500 });
  }
}
