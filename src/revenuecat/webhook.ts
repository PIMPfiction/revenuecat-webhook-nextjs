import { rejectWebhook } from "./auth";
import type { Env } from "./env";
import { resolveUser } from "./identity";

/** The RevenueCat event fields this server reads. Any of them can be missing or null. */
export interface RevenueCatEvent {
  id: string;
  type: string;
  event_timestamp_ms: number;
  app_user_id?: string | null;
  original_app_user_id?: string | null;
  aliases?: string[] | null;
  transferred_from?: string[] | null;
  transferred_to?: string[] | null;
  product_id?: string | null;
  entitlement_ids?: string[] | null;
  transaction_id?: string | null;
  original_transaction_id?: string | null;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  period_type?: string | null;
  cancel_reason?: string | null;
  quantity?: number | null;
  price?: number | null;
  store?: string | null;
  environment?: string | null;
}

type Status = "active" | "cancelled" | "billing_issue" | "paused" | "expired" | "refunded";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Everything else is acknowledged and ignored, including types RevenueCat adds later. */
const HANDLED = new Set([
  "INITIAL_PURCHASE",
  "RENEWAL",
  "NON_RENEWING_PURCHASE",
  "CANCELLATION",
  "UNCANCELLATION",
  "EXPIRATION",
  "BILLING_ISSUE",
  "PRODUCT_CHANGE",
  "SUBSCRIPTION_PAUSED",
  "SUBSCRIPTION_EXTENDED",
  "REFUND_REVERSED",
  "TEMPORARY_ENTITLEMENT_GRANT",
  "TRANSFER",
]);

export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "Use POST" }, { status: 405 });

  // The signature covers the exact bytes, so check it before parsing.
  const raw = await request.arrayBuffer();
  const rejection = await rejectWebhook(request, raw, env);
  if (rejection) return rejection;

  let event: RevenueCatEvent | undefined;
  try {
    event = (JSON.parse(new TextDecoder().decode(raw)) as { event?: RevenueCatEvent } | null)?.event;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (
    typeof event?.id !== "string" ||
    typeof event.type !== "string" ||
    typeof event.event_timestamp_ms !== "number"
  ) {
    return Response.json({ error: "Not a RevenueCat event" }, { status: 400 });
  }

  // RevenueCat retries anything but a 200. If this throws, the Worker answers 500 and the retry is safe.
  const result = await applyEvent(env, event);
  console.log(JSON.stringify({ message: "revenuecat event", id: event.id, type: event.type, result }));
  return Response.json({ result });
}

export async function applyEvent(
  env: Env,
  event: RevenueCatEvent,
): Promise<"processed" | "duplicate" | "ignored"> {
  if (!HANDLED.has(event.type)) return "ignored";
  if (event.environment === "SANDBOX" && env.ACCEPT_SANDBOX === "false") return "ignored";
  const user = resolveUser(event);
  if (!user) return "ignored";

  const { userId, otherIds } = user;
  const now = Date.now();
  const delivery = crypto.randomUUID();
  const { product, isPack } = await lookUp(env.DB, event);

  // One batch is one transaction. The first statement records the event, and
  // every later one only runs if this delivery is the one that recorded it, so
  // a duplicate changes nothing and a failure leaves nothing half done.
  const recorded = "EXISTS (SELECT 1 FROM rc_events WHERE event_id = ?1 AND delivery = ?2)";
  const run = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(sql).bind(event.id, delivery, ...values);

  const statements = [
    run(
      `INSERT INTO rc_events (event_id, delivery, type, user_id, product_id, transaction_id, store,
                           environment, price_usd, event_at_ms, received_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (event_id) DO NOTHING`,
      event.type,
      userId,
      event.product_id ?? null,
      event.transaction_id ?? null,
      event.store ?? null,
      event.environment ?? null,
      event.price ?? null,
      event.event_timestamp_ms,
      now,
    ),
    run(
      `INSERT INTO rc_credits (user_id, updated_at_ms) SELECT ?3, ?4 WHERE ${recorded}
       ON CONFLICT (user_id) DO NOTHING`,
      userId,
      now,
    ),
  ];

  if (otherIds.length > 0) {
    const others = JSON.stringify(otherIds);
    const fromOthers = `user_id IN (SELECT value FROM json_each(?3)) AND ${recorded}`;
    statements.push(
      run(
        `UPDATE rc_credits SET
           subscription_credits = subscription_credits +
             (SELECT COALESCE(SUM(subscription_credits), 0) FROM rc_credits WHERE user_id IN (SELECT value FROM json_each(?3))),
           purchased_credits = purchased_credits +
             (SELECT COALESCE(SUM(purchased_credits), 0) FROM rc_credits WHERE user_id IN (SELECT value FROM json_each(?3)))
         WHERE user_id = ?4 AND ${recorded}`,
        others,
        userId,
      ),
      run(`DELETE FROM rc_credits WHERE ${fromOthers}`, others),
      run(`UPDATE rc_subscriptions SET user_id = ?4 WHERE ${fromOthers}`, others, userId),
      run(`UPDATE rc_events SET user_id = ?4 WHERE ${fromOthers}`, others, userId),
    );
  }

  const change = creditChange(event, product, isPack, env.RENEWAL_CREDITS === "add");
  if (change) {
    // Store the change with the event first, then add it to the balance. The
    // events table is therefore a full history of where credits came from.
    // The IS NOT NULL checks are always true: D1 wants every bound value used.
    statements.push(
      run(
        `UPDATE rc_events SET credits_delta = ${change.sql}
         WHERE event_id = ?1 AND delivery = ?2 AND ?3 IS NOT NULL
           AND ?4 IS NOT NULL AND ?5 IS NOT NULL AND ?6 IS NOT NULL AND ?7 IS NOT NULL`,
        userId,
        change.amount,
        subscriptionKey(event, userId),
        event.event_timestamp_ms,
        event.transaction_id ?? "",
      ),
      run(
        `UPDATE rc_credits SET
           ${change.bucket} = ${change.bucket} + (SELECT credits_delta FROM rc_events WHERE event_id = ?1),
           updated_at_ms = ?4
         WHERE user_id = ?3 AND ${recorded}`,
        userId,
        now,
      ),
    );
  }

  const subscription = subscriptionState(event, isPack);
  if (subscription) {
    statements.push(
      // A real event for this customer replaces any temporary access.
      run(`DELETE FROM rc_subscriptions WHERE original_transaction_id = ?3 AND ${recorded}`, temporaryKey(userId)),
      // Events can arrive out of order. An older one never overwrites a newer one.
      run(
        `INSERT INTO rc_subscriptions (original_transaction_id, user_id, product_id, entitlement_ids, status,
                                    will_renew, expires_at_ms, store, environment, last_event_at_ms)
         SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE ${recorded}
         ON CONFLICT (original_transaction_id) DO UPDATE SET
           user_id = excluded.user_id,
           product_id = excluded.product_id,
           entitlement_ids = excluded.entitlement_ids,
           status = excluded.status,
           will_renew = excluded.will_renew,
           expires_at_ms = excluded.expires_at_ms,
           store = excluded.store,
           environment = excluded.environment,
           last_event_at_ms = excluded.last_event_at_ms
         WHERE excluded.last_event_at_ms >= rc_subscriptions.last_event_at_ms`,
        event.type === "TEMPORARY_ENTITLEMENT_GRANT" ? temporaryKey(userId) : subscriptionKey(event, userId),
        userId,
        event.product_id ?? null,
        JSON.stringify(event.entitlement_ids ?? []),
        subscription.status,
        subscription.willRenew ? 1 : 0,
        subscription.expiresAtMs,
        event.store ?? null,
        event.environment ?? null,
        event.event_timestamp_ms,
      ),
    );
  }

  const [recordedEvent] = await env.DB.batch(statements);
  return recordedEvent?.meta.changes ? "processed" : "duplicate";
}

/** The ID that stays the same for the whole life of a subscription. */
function subscriptionKey(event: RevenueCatEvent, userId: string): string {
  return event.original_transaction_id ?? event.transaction_id ?? `${userId}:${event.product_id ?? ""}`;
}

const temporaryKey = (userId: string) => `temporary:${userId}`;

interface Product {
  credits: number;
  trial_credits: number | null;
}

/** Finds the product's credits, and whether the transaction was a one-time purchase (refunds do not say). */
async function lookUp(
  db: D1Database,
  event: RevenueCatEvent,
): Promise<{ product: Product | undefined; isPack: boolean }> {
  const [products, purchases] = (await db.batch([
    db.prepare("SELECT credits, trial_credits FROM rc_products WHERE product_id = ?").bind(event.product_id ?? ""),
    db
      .prepare("SELECT 1 FROM rc_events WHERE transaction_id = ? AND type = 'NON_RENEWING_PURCHASE' LIMIT 1")
      .bind(event.transaction_id ?? ""),
  ])) as [D1Result<Product>, D1Result];
  return {
    product: products.results[0],
    isPack: event.type === "NON_RENEWING_PURCHASE" || purchases.results.length > 0,
  };
}

/** What an event says about access, or null if it says nothing. */
function subscriptionState(
  event: RevenueCatEvent,
  isPack: boolean,
): { status: Status; willRenew: boolean; expiresAtMs: number | null } | null {
  // A credit pack unlocks nothing. A lifetime purchase does, and has entitlements.
  if (isPack && !event.entitlement_ids?.length) return null;

  const expiresAtMs = event.expiration_at_ms ?? null;
  switch (event.type) {
    case "INITIAL_PURCHASE":
    case "RENEWAL":
    case "UNCANCELLATION":
    case "SUBSCRIPTION_EXTENDED":
    case "REFUND_REVERSED":
      return { status: "active", willRenew: !isPack, expiresAtMs };
    case "NON_RENEWING_PURCHASE":
      return { status: "active", willRenew: false, expiresAtMs };
    case "CANCELLATION":
      if (isPack || event.cancel_reason === "CUSTOMER_SUPPORT") {
        return { status: "refunded", willRenew: false, expiresAtMs };
      }
      // Cancelling only turns off renewal. The customer keeps what they paid for until it expires.
      return {
        status: event.cancel_reason === "BILLING_ERROR" ? "billing_issue" : "cancelled",
        willRenew: false,
        expiresAtMs,
      };
    case "BILLING_ISSUE":
      return {
        status: "billing_issue",
        willRenew: false,
        expiresAtMs: event.grace_period_expiration_at_ms ?? expiresAtMs,
      };
    case "SUBSCRIPTION_PAUSED":
      // The pause starts when the current period ends.
      return { status: "paused", willRenew: false, expiresAtMs };
    case "EXPIRATION":
      return { status: "expired", willRenew: false, expiresAtMs };
    case "TEMPORARY_ENTITLEMENT_GRANT":
      // RevenueCat could not reach the store. It grants at most 24 hours.
      return { status: "active", willRenew: false, expiresAtMs: event.event_timestamp_ms + DAY_MS };
    default:
      // PRODUCT_CHANGE is only a notice. A purchase or renewal follows when the new plan starts.
      return null;
  }
}

interface CreditChange {
  bucket: "subscription_credits" | "purchased_credits";
  amount: number;
  /** ?3 user, ?4 amount, ?5 subscription, ?6 event time, ?7 transaction */
  sql: string;
}

/** How an event changes the balance, or null if it does not. */
function creditChange(
  event: RevenueCatEvent,
  product: Product | undefined,
  isPack: boolean,
  carryOver: boolean,
): CreditChange | null {
  const bucket = isPack ? "purchased_credits" : "subscription_credits";
  const balance = `(SELECT ${bucket} FROM rc_credits WHERE user_id = ?3)`;
  const outdated =
    "EXISTS (SELECT 1 FROM rc_subscriptions WHERE original_transaction_id = ?5 AND last_event_at_ms > ?6)";

  switch (event.type) {
    case "INITIAL_PURCHASE":
    case "RENEWAL":
    case "NON_RENEWING_PURCHASE": {
      if (!product) {
        console.warn(`Product "${event.product_id}" is not in rc_products, so it gave no credits`);
        return null;
      }
      if (isPack) return { bucket, amount: product.credits * (event.quantity ?? 1), sql: "?4" };
      const amount =
        event.period_type === "TRIAL" ? (product.trial_credits ?? product.credits) : product.credits;
      return {
        bucket,
        amount,
        sql: carryOver ? "?4" : `CASE WHEN ${outdated} THEN 0 ELSE ?4 - ${balance} END`,
      };
    }

    case "CANCELLATION":
      if (isPack) {
        // Take back what this purchase gave, but never go below zero.
        return {
          bucket,
          amount: 0,
          sql: `-MIN(${balance}, (SELECT COALESCE(SUM(credits_delta), 0) FROM rc_events
                  WHERE transaction_id = ?7 AND type = 'NON_RENEWING_PURCHASE'))`,
        };
      }
      return event.cancel_reason === "CUSTOMER_SUPPORT" ? endOfSubscription(outdated, balance) : null;

    case "EXPIRATION":
      return isPack ? null : endOfSubscription(outdated, balance);

    case "REFUND_REVERSED":
      return {
        bucket,
        amount: 0,
        sql: `-(SELECT COALESCE(SUM(credits_delta), 0) FROM rc_events
                WHERE transaction_id = ?7 AND type = 'CANCELLATION')`,
      };

    default:
      return null;
  }
}

/** Removes unused plan credits, unless another subscription is still running. */
function endOfSubscription(outdated: string, balance: string): CreditChange {
  return {
    bucket: "subscription_credits",
    amount: 0,
    sql: `CASE WHEN ${outdated} OR EXISTS (
              SELECT 1 FROM rc_subscriptions
              WHERE user_id = ?3 AND original_transaction_id != ?5
                AND status NOT IN ('expired', 'refunded')
                AND expires_at_ms > ?6
            ) THEN 0 ELSE -${balance} END`,
  };
}
