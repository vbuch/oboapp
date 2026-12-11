import type { SourceImage } from "../../lib/source-vision";
import { TOPLO_ORIGIN } from "./news";

const HTML_LIMIT = 1024 * 1024;
const IMAGE_LIMIT = 4 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_SIGNATURE = Buffer.from([255, 216, 255]);

async function download(url: string, limit: number, allowedTypes: string[], fetcher: typeof fetch) {
  const parsed = new URL(url);
  if (parsed.origin !== TOPLO_ORIGIN || parsed.username || parsed.password) {
    throw new Error("Untrusted Toplo resource origin");
  }
  const response = await fetcher(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  const mimeType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!response.ok || !response.body || !mimeType || !allowedTypes.includes(mimeType)) {
    await response.body?.cancel();
    throw new Error(`Invalid Toplo resource response at ${url} (HTTP ${response.status})`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (Number(response.headers.get("content-length")) > limit) {
      throw new Error("Toplo resource exceeds download limit");
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.length;
      if (length > limit) {
        throw new Error("Toplo resource exceeds download limit");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return { bytes: Buffer.concat(chunks, length), mimeType };
}

export async function downloadHtml(url: string, fetcher: typeof fetch): Promise<string> {
  const { bytes } = await download(url, HTML_LIMIT, ["text/html"], fetcher);
  return bytes.toString("utf8");
}

export async function downloadSlide(url: string, fetcher: typeof fetch): Promise<SourceImage> {
  const { bytes, mimeType } = await download(url, IMAGE_LIMIT, ["image/jpeg", "image/png"], fetcher);
  if (mimeType === "image/png" && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return { bytes, mimeType };
  }
  if (mimeType === "image/jpeg" && bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) {
    return { bytes, mimeType };
  }
  throw new Error("Toplo slide bytes do not match the advertised image format");
}
