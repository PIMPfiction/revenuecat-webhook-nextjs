import type { Env } from "./env";

/** Renewal events can arrive a little late. Do not lock out a renewing customer meanwhile. */
const RENEWAL_LEEWAY_MS = 24 * 60 * 60 * 1000;

export interface Credits {
  total: number;
  /** From the current plan. Used first, and removed when the subscription ends. */
  subscription: number;
  /** From one-time purchases. Never expire. */
  purchased: number;
}

export interface Subscription {
  product_id: string | null;
  entitlements: string[];
  /** active, cancelled, billing_issue, paused, expired or refunded */
  status: string;
  active: boolean;
  will_renew: boolean;
  /** null means it never expires. */
  expires_at: string | null;
  store: string | null;
}

export interface Customer {
  user_id: string;
  active: boolean;
  entitlements: string[];
  credits: Credits;
  subscriptions: Subscription[];
}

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

const toCredits = (row: CreditsRow | undefined): Credits => ({
  total: (row?.subscription_credits ?? 0) + (row?.purchased_credits ?? 0),
  subscription: row?.subscription_credits ?? 0,
  purchased: row?.purchased_credits ?? 0,
});

/** A customer's access and credits. Someone who never bought anything is inactive with zero credits. */
export async function getCustomer(env: Env, userId: string): Promise<Customer> {
  const [rows, credits] = (await env.DB.batch([
    env.DB.prepare("SELECT * FROM rc_subscriptions WHERE user_id = ? ORDER BY last_event_at_ms DESC").bind(userId),
    env.DB.prepare("SELECT * FROM rc_credits WHERE user_id = ?").bind(userId),
  ])) as [D1Result<SubscriptionRow>, D1Result<CreditsRow>];

  const now = Date.now();
  const subscriptions = rows.results.map((row) => ({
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
  const active = subscriptions.filter((subscription) => subscription.active);

  return {
    user_id: userId,
    active: active.length > 0,
    entitlements: [...new Set(active.flatMap((subscription) => subscription.entitlements))],
    credits: toCredits(credits.results[0]),
    subscriptions,
  };
}

/** Takes credits and returns the new balance, or null if there are not enough. Plan credits go first. */
export async function spendCredits(env: Env, userId: string, amount: number): Promise<Credits | null> {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError("amount must be a positive whole number");
  }

  // The check and the deduction are one statement, so parallel requests cannot overspend.
  const row = await env.DB.prepare(
    `UPDATE rc_credits SET
       subscription_credits = subscription_credits - MIN(subscription_credits, ?1),
       purchased_credits = purchased_credits - MAX(0, ?1 - subscription_credits),
       updated_at_ms = ?3
     WHERE user_id = ?2 AND subscription_credits + purchased_credits >= ?1
     RETURNING subscription_credits, purchased_credits`,
  )
    .bind(amount, userId, Date.now())
    .first<CreditsRow>();
  return row ? toCredits(row) : null;
}
