import { z } from "zod";
import { callGeminiApi } from "./ai-client";

export interface SourceImage {
  mimeType: "image/png" | "image/jpeg";
  bytes: Buffer;
}

/** Source adapters supply both the transcription instructions and the output contract. */
export async function readSourceImage<T extends z.ZodType>(
  image: SourceImage,
  model: string,
  instructions: string,
  schema: T,
): Promise<z.output<T>> {
  const raw = await callGeminiApi({
    model,
    systemInstruction: instructions,
    contents: "Transcribe the facts printed on this bulletin slide.",
    inlineImage: { mimeType: image.mimeType, data: image.bytes.toString("base64") },
    responseSchema: z.toJSONSchema(schema),
    timeoutMs: 45_000,
  });
  if (!raw) {
    throw new Error("The vision service returned no slide transcription");
  }
  return schema.parse(JSON.parse(raw));
}
