import { describe, expect, it, vi } from "vitest";
import { DualWriteAdapter } from "./dual-write";
import { createOrReadImmutable } from "./immutable-create";
import type { DbClient, ImmutableWrite } from "./types";

function backend() {
  const values = new Map<string, Record<string, unknown>>();
  const createOne = vi.fn(async (_collection: string, data: Record<string, unknown>, id: string) => {
    if (values.has(id)) {
      throw Object.assign(new Error("Already exists"), { code: "already-exists" });
    }
    values.set(id, { ...data });
    return id;
  });
  const findOne = vi.fn(async (_collection: string, id: string) => {
    const row = values.get(id);
    return row ? { ...row, _id: id } : null;
  });
  return { client: { createOne, findOne } as unknown as DbClient, createOne, findOne };
}

const write: ImmutableWrite = {
  collection: "checkpoints",
  id: "image-key",
  data: { image: "image-key", members: ["later-candidate"] },
  acceptExisting: (stored) => {
    return stored.image === "image-key" && Array.isArray(stored.members);
  },
};

describe("createOrReadImmutable", () => {
  it("repairs only the winning primary checkpoint after concurrent proposals", async () => {
    const primary = backend();
    const replica = backend();
    const client = new DualWriteAdapter("firestore", primary.client, replica.client);
    const first = { image: "image-key", members: ["first-winner"] };
    await primary.createOne(write.collection, first, write.id);
    const results = await Promise.all([
      createOrReadImmutable(client, write),
      createOrReadImmutable(client, { ...write, data: { image: "image-key", members: ["another"] } }),
    ]);
    expect(results).toEqual([{ created: false, data: first }, { created: false, data: first }]);
    expect(replica.createOne).toHaveBeenCalledTimes(2);
    for (const [, fields] of replica.createOne.mock.calls) {
      expect(fields).toEqual(first);
    }
    expect(await replica.findOne(write.collection, write.id)).toEqual({ _id: write.id, ...first });
  });

  it("propagates read failures on a duplicate and retries against the actual stored record", async () => {
    const primary = backend();
    const replica = backend();
    const client = new DualWriteAdapter("mongodb", replica.client, primary.client);
    expect(await createOrReadImmutable(client, write)).toEqual({ created: true, data: write.data });
    replica.findOne.mockRejectedValueOnce(new Error("replica read timeout"));
    await expect(createOrReadImmutable(client, write)).rejects.toThrow("replica read timeout");
    expect(await createOrReadImmutable(client, write)).toEqual({ created: false, data: write.data });
  });

  it("requires a readable matching document before calling a duplicate acceptable", async () => {
    const single = backend();
    await createOrReadImmutable(single.client, write);
    single.findOne.mockResolvedValueOnce(null);
    await expect(createOrReadImmutable(single.client, write)).rejects.toThrow("missing after a duplicate");
    single.findOne.mockResolvedValueOnce({ _id: "other", ...write.data });
    await expect(createOrReadImmutable(single.client, write)).rejects.toThrow("different content");
    await expect(createOrReadImmutable(single.client, {
      ...write, data: { _id: "other", ...write.data },
    })).rejects.toThrow("separately");
  });
});
