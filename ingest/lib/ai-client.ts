import { GoogleGenAI } from "@google/genai";
import {
  formatIngestErrorText,
  getIngestErrorRecorder,
  type IngestErrorRecorder,
} from "./ingest-errors";
import { delay } from "./delay";

let ai: GoogleGenAI | null = null;

const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1000;

// HTTP status codes that indicate a transient error worth retrying
const RETRYABLE_STATUS_CODES = new Set([429, 500, 503]);
const RETRYABLE_STATUS_NAMES = new Set(["UNAVAILABLE", "RESOURCE_EXHAUSTED"]);

/**
 * Gets or creates the Gemini AI client instance
 */
function getAiClient(): GoogleGenAI {
  ai ??= new GoogleGenAI({ apiKey: process.env.GOOGLE_AI_API_KEY ?? "" });
  return ai;
}

export interface GeminiApiOptions {
  readonly model: string;
  readonly contents: string;
  readonly inlineImage?: { readonly mimeType: string; readonly data: string };
  readonly systemInstruction: string;
  readonly responseSchema?: unknown;
  readonly timeoutMs?: number;
}

function hasRetryableStatus(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const code = "code" in value ? value.code : undefined;
  const status = "status" in value ? value.status : undefined;
  return (typeof code === "number" && RETRYABLE_STATUS_CODES.has(code))
    || (typeof status === "number" && RETRYABLE_STATUS_CODES.has(status))
    || (typeof status === "string" && RETRYABLE_STATUS_NAMES.has(status));
}

/** Google SDK versions expose either a structured status or a message containing the API error JSON. */
export function isRetryableError(error: unknown): boolean {
  let message = error;
  if (error && typeof error === "object") {
    if (hasRetryableStatus(error) || ("error" in error && hasRetryableStatus(error.error))) {
      return true;
    }
    if ("message" in error) {
      message = error.message;
    }
  }
  if (typeof message !== "string") {
    return false;
  }
  const code = /"code"\s*:\s*(\d+)/u.exec(message)?.[1];
  const status = /"status"\s*:\s*"([^"]+)"/u.exec(message)?.[1];
  return RETRYABLE_STATUS_CODES.has(Number(code)) || RETRYABLE_STATUS_NAMES.has(status ?? "");
}

/**
 * Calls the Gemini API with the provided options.
 * Retries up to MAX_RETRIES times with exponential backoff on transient errors.
 */
export async function callGeminiApi(
  options: GeminiApiOptions,
  ingestErrors?: IngestErrorRecorder,
): Promise<string | null> {
  const recorder = getIngestErrorRecorder(ingestErrors);
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const client = getAiClient();
      const response = await client.models.generateContent({
        model: options.model,
        contents: options.inlineImage
          ? {
              role: "user",
              parts: [{ text: options.contents }, { inlineData: options.inlineImage }],
            }
          : options.contents,
        config: {
          systemInstruction: options.systemInstruction,
          responseMimeType: "application/json",
          ...(options.timeoutMs ? { httpOptions: { timeout: options.timeoutMs } } : {}),
          ...(options.responseSchema
            ? { responseJsonSchema: options.responseSchema }
            : {}),
        },
      });

      return response.text || "";
    } catch (error) {
      lastError = error;

      if (attempt < MAX_RETRIES && isRetryableError(error)) {
        const delayMs = BASE_RETRY_DELAY_MS * Math.pow(2, attempt);
        recorder.warn(
          `Gemini API call failed (retry ${attempt + 1}/${MAX_RETRIES}), retrying in ${delayMs}ms: ${formatIngestErrorText(error)}`,
        );
        await delay(delayMs);
      } else {
        break;
      }
    }
  }

  recorder.warn(
    `Error calling Gemini API: ${formatIngestErrorText(lastError)}`,
  );
  return null;
}
