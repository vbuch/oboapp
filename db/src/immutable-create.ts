import { isDeepStrictEqual } from "node:util";
import type { DbClient, ImmutableWrite, ImmutableWriteResult } from "./types";

type ImmutableStore = Pick<DbClient, "createOne" | "findOne">;
type Fields = Record<string, unknown>;

function isDuplicateCreate(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return error.code === 6 || error.code === 11000 || error.code === "already-exists";
}

function rejectEmbeddedId(write: ImmutableWrite): void {
  if (Object.hasOwn(write.data, "_id")) {
    throw new Error("Specify the immutable document ID separately from its fields");
  }
}

function differentContent({ collection, id }: ImmutableWrite): Error {
  return new Error(`Immutable document ${collection}/${id} already has different content`);
}

async function readFields(db: ImmutableStore, write: ImmutableWrite): Promise<Fields | null> {
  const stored = await db.findOne(write.collection, write.id);
  if (!stored) {
    return null;
  }
  const { _id, ...fields } = stored;
  if (_id !== undefined && _id !== write.id) {
    throw differentContent(write);
  }
  return fields;
}

async function createOnOne(db: ImmutableStore, write: ImmutableWrite): Promise<ImmutableWriteResult> {
  const { collection, id, data, acceptExisting } = write;
  try {
    await db.createOne(collection, data, id);
    return { created: true, data };
  } catch (error) {
    if (!isDuplicateCreate(error)) {
      throw error;
    }
  }

  const stored = await readFields(db, write);
  if (!stored) {
    throw new Error(`Immutable document ${collection}/${id} is missing after a duplicate create`);
  }
  if (!acceptExisting(stored)) {
    throw differentContent(write);
  }
  return { created: false, data: stored };
}

/** All dual-write clients use the same coordinator, regardless of their read source.
 * Read both copies before proposing a new value so repair preserves existing observations.
 * Atomic creates elect a single first writer when both stores start empty.
 */
export async function createOnBothStores(
  coordinator: ImmutableStore,
  replica: ImmutableStore,
  write: ImmutableWrite,
): Promise<ImmutableWriteResult> {
  rejectEmbeddedId(write);
  const [onCoordinator, onReplica] = await Promise.all([
    readFields(coordinator, write),
    readFields(replica, write),
  ]);
  const existing = onCoordinator ?? onReplica;
  if (existing && !write.acceptExisting(existing)) {
    throw differentContent(write);
  }
  const winner = onCoordinator
    ? { created: false, data: onCoordinator }
    : await createOnOne(coordinator, { ...write, data: existing ?? write.data });
  const acceptReplica = write.acceptReplica ?? isDeepStrictEqual;
  if (onReplica) {
    if (!acceptReplica(onReplica, winner.data)) {
      throw differentContent(write);
    }
  } else {
    await createOnOne(replica, {
      ...write,
      data: winner.data,
      acceptExisting: (stored) => {
        return acceptReplica(stored, winner.data);
      },
    });
  }
  return { created: existing === null && winner.created, data: winner.data };
}

/** Resolve when all configured stores contain the accepted record. */
export async function createOrReadImmutable(db: DbClient, write: ImmutableWrite): Promise<ImmutableWriteResult> {
  if (db.createImmutableOnBoth) {
    return db.createImmutableOnBoth(write);
  }
  rejectEmbeddedId(write);
  return createOnOne(db, write);
}
