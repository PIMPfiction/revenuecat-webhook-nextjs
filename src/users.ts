import type { Env } from "./env";

/** Renewal events can arrive a little late. Do not lock out a renewing customer meanwhile. */
const RENEWAL_LEEWAY_MS = 24 * 60 * 60 * 1000;

interface SubscriptionRow {
  product_id: string | null;
  entitlement_ids: string;
  status: string;
  will_renew: number;
  expires_at_ms: number | null;
  store: string | null;
}

interface CreditsRow {
  subscription_credits: number;
  purchased_credits: number;
}

const formatCredits = (row: CreditsRow | null | undefined) => ({
  total: (row?.subscription_credits ?? 0) + (row?.purchased_credits ?? 0),
  subscription: row?.subscription_credits ?? 0,
  purchased: row?.purchased_credits ?? 0,
});

/** GET /v1/users/:id */
export async function getUser(env: Env, userId: string): Promise<Response> {
  const [subscriptions, credits] = (await env.DB.batch([
    env.DB.prepare("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY last_event_at_ms DESC").bind(userId),
    env.DB.prepare("SELECT * FROM credits WHERE user_id = ?").bind(userId),
  ])) as [D1Result<SubscriptionRow>, D1Result<CreditsRow>];

  const now = Date.now();
  const list = subscriptions.results.map((row) => ({
    product_id: row.product_id,
    entitlements: JSON.parse(row.entitlement_ids) as string[],
    status: row.status,
    active:
      row.status !== "expired" &&
      row.status !== "refunded" &&
      (row.expires_at_ms === null || row.expires_at_ms + (row.will_renew ? RENEWAL_LEEWAY_MS : 0) > now),
    will_renew: row.will_renew === 1,
    expires_at: row.expires_at_ms === null ? null : new Date(row.expires_at_ms).toISOString(),
    store: row.store,
  }));
  const active = list.filter((subscription) => subscription.active);

  return Response.json({
    user_id: userId,
    active: active.length > 0,
    entitlements: [...new Set(active.flatMap((subscription) => subscription.entitlements))],
    credits: formatCredits(credits.results[0]),
    subscriptions: list,
  });
}

/** POST /v1/users/:id/spend with {"amount": 10}. Plan credits go first, because they expire. */
export async function spendCredits(env: Env, userId: string, request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { amount?: unknown } | null;
  const amount = body?.amount;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    return Response.json({ error: "amount must be a positive whole number" }, { status: 400 });
  }

  // The check and the deduction are one statement, so parallel requests cannot overspend.
  const row = await env.DB.prepare(
    `UPDATE credits SET
       subscription_credits = subscription_credits - MIN(subscription_credits, ?1),
       purchased_credits = purchased_credits - MAX(0, ?1 - subscription_credits),
       updated_at_ms = ?3
     WHERE user_id = ?2 AND subscription_credits + purchased_credits >= ?1
     RETURNING subscription_credits, purchased_credits`,
  )
    .bind(amount, userId, Date.now())
    .first<CreditsRow>();

  return row
    ? Response.json({ credits: formatCredits(row) })
    : Response.json({ error: "Not enough credits" }, { status: 402 });
}
