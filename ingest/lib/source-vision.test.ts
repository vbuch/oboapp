import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { callGeminiApi } from "./ai-client";
import { readSourceImage } from "./source-vision";

vi.mock("./ai-client", () => ({ callGeminiApi: vi.fn() }));
const image = { bytes: Buffer.from([255, 216, 255]), mimeType: "image/jpeg" } as const;
const schema = z.strictObject({ count: z.number().int().nonnegative() });

describe("structured source image reader", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("sends a bounded inline image request to the selected model and validates the result", async () => {
    vi.mocked(callGeminiApi).mockResolvedValue('{"count":716}');
    await expect(readSourceImage(image, "test-model", "Read a count.", schema)).resolves.toEqual({ count: 716 });
    expect(callGeminiApi).toHaveBeenCalledWith(expect.objectContaining({
      model: "test-model", timeoutMs: 45_000, systemInstruction: "Read a count.",
      inlineImage: { mimeType: "image/jpeg", data: "/9j/" },
    }));
  });

  it("fails closed for missing, malformed or schema-invalid output", async () => {
    for (const raw of [null, "unknown", '{"count":-1}']) {
      vi.mocked(callGeminiApi).mockResolvedValue(raw);
      await expect(readSourceImage(image, "model", "Read.", schema)).rejects.toThrow();
    }
  });
});
