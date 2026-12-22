import type { RevenueCatEvent } from "./webhook";

const isAnonymous = (id: string) => id.startsWith("$RCAnonymousID:");

const clean = (ids: unknown): string[] =>
  Array.isArray(ids)
    ? [...new Set(ids.filter((id): id is string => typeof id === "string").map((id) => id.trim()))].filter(Boolean)
    : [];

/**
 * RevenueCat can know one customer by several IDs. This picks the ID to store
 * data under (your own user ID when there is one, never an anonymous ID if it
 * can be avoided) and lists the other IDs whose data belongs to the same person.
 */
export function resolveUser(event: RevenueCatEvent): { userId: string; otherIds: string[] } | null {
  // A TRANSFER has no app_user_id. It names the old and new owners instead.
  const isTransfer = event.type === "TRANSFER";
  const owners = isTransfer
    ? clean(event.transferred_to)
    : clean([event.app_user_id, event.original_app_user_id, ...clean(event.aliases)]);

  const userId = owners.find((id) => !isAnonymous(id)) ?? owners[0];
  if (!userId) return null;

  const everyone = isTransfer ? [...owners, ...clean(event.transferred_from)] : owners;
  return { userId, otherIds: [...new Set(everyone)].filter((id) => id !== userId) };
}
