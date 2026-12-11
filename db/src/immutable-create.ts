import type { DbClient, ImmutableWrite, ImmutableWriteResult } from "./types";

function isDuplicateCreate(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return error.code === 6 || error.code === 11000 || error.code === "already-exists";
}

export async function createImmutableOnOne(
  db: Pick<DbClient, "createOne" | "findOne">,
  write: ImmutableWrite,
): Promise<ImmutableWriteResult> {
  const { collection, id, data, acceptExisting } = write;
  if (Object.hasOwn(data, "_id")) {
    throw new Error("Specify the immutable document ID separately from its fields");
  }
  try {
    await db.createOne(collection, data, id);
    return { created: true, data };
  } catch (error) {
    if (!isDuplicateCreate(error)) {
      throw error;
    }
  }

  const stored = await db.findOne(collection, id);
  if (!stored) {
    throw new Error(`Immutable document ${collection}/${id} is missing after a duplicate create`);
  }
  const { _id, ...fields } = stored;
  if ((_id !== undefined && _id !== id) || !acceptExisting(fields)) {
    throw new Error(`Immutable document ${collection}/${id} already has different content`);
  }
  return { created: false, data: fields };
}

/** Return only once all configured stores contain the winning immutable row.
 * Retrying a failed mirror preserves the original primary fields and fills the missing copy.
 */
export function createOrReadImmutable(db: DbClient, write: ImmutableWrite): Promise<ImmutableWriteResult> {
  if (db.createImmutableOnBoth) {
    return db.createImmutableOnBoth(write);
  }
  return createImmutableOnOne(db, write);
}
