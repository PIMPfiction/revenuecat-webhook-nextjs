import { applyD1Migrations } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";
import type { RevenueCatEvent } from "../src/revenuecat/webhook";

const bindings = testEnv as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const DAY = 24 * 60 * 60 * 1000;
const start = Date.now();
const env: Env = {
  DB: bindings.DB,
  RENEWAL_CREDITS: "reset",
  ACCEPT_SANDBOX: "true",
  REVENUECAT_WEBHOOK_SECRET: "webhook-secret",
  API_SECRET: "api-secret",
};

let nextId = 0;
/** Later calls get later timestamps, unless the test sets its own. */
function event(type: string, fields: Partial<RevenueCatEvent> = {}): RevenueCatEvent {
  nextId++;
  return {
    id: `event-${nextId}`,
    type,
    event_timestamp_ms: start + nextId,
    app_user_id: "alice",
    original_app_user_id: "alice",
    aliases: ["alice"],
    product_id: "monthly",
    entitlement_ids: ["pro"],
    transaction_id: `tx-${nextId}`,
    original_transaction_id: "sub-1",
    expiration_at_ms: start + 30 * DAY,
    environment: "PRODUCTION",
    store: "APP_STORE",
    ...fields,
  };
}

const pack = (type: string, fields: Partial<RevenueCatEvent> = {}) =>
  event(type, {
    product_id: "pack",
    entitlement_ids: null,
    expiration_at_ms: null,
    transaction_id: "pack-1",
    original_transaction_id: "pack-1",
    ...fields,
  });

const post = (body: string, headers: Record<string, string>, overrides: Partial<Env> = {}) =>
  worker.fetch(
    new Request("https://example.com/webhooks/revenuecat", { method: "POST", body, headers }),
    { ...env, ...overrides },
  );

async function send(body: RevenueCatEvent, overrides: Partial<Env> = {}): Promise<string> {
  const response = await post(JSON.stringify({ event: body }), { Authorization: "Bearer webhook-secret" }, overrides);
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: string }).result;
}

const api = (path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://example.com/v1/users/${path}`, { headers: { Authorization: "Bearer api-secret" }, ...init }),
    env,
  );

interface User {
  active: boolean;
  entitlements: string[];
  credits: { total: number; subscription: number; purchased: number };
  subscriptions: { status: string; will_renew: boolean; active: boolean; product_id: string }[];
}
const user = async (id = "alice") => (await (await api(encodeURIComponent(id))).json()) as User;
const spend = (amount: unknown, id = "alice") =>
  api(`${id}/spend`, { method: "POST", body: JSON.stringify({ amount }) });

beforeEach(async () => {
  await applyD1Migrations(bindings.DB, bindings.TEST_MIGRATIONS);
  await bindings.DB.batch(["rc_products", "rc_credits", "rc_subscriptions", "rc_events"].map((t) => bindings.DB.prepare(`DELETE FROM ${t}`)));
  await bindings.DB.prepare(
    "INSERT INTO rc_products VALUES ('monthly', 1000, 50), ('yearly', 12000, NULL), ('pack', 100, NULL)",
  ).run();
});

describe("webhook security", () => {
  const body = JSON.stringify({ event: event("TEST") });

  it("accepts the secret with or without Bearer", async () => {
    expect((await post(body, { Authorization: "webhook-secret" })).status).toBe(200);
    expect((await post(body, { Authorization: "bearer webhook-secret" })).status).toBe(200);
  });

  it("rejects a wrong or missing secret", async () => {
    expect((await post(body, { Authorization: "nope" })).status).toBe(401);
    expect((await post(body, {})).status).toBe(401);
  });

  it("refuses to run without any secret", async () => {
    expect((await post(body, {}, { REVENUECAT_WEBHOOK_SECRET: undefined })).status).toBe(503);
  });

  it("does not accept the API secret on the webhook or the webhook secret on the API", async () => {
    expect((await post(body, { Authorization: "api-secret" })).status).toBe(401);
    expect((await api("alice", { headers: { Authorization: "webhook-secret" } })).status).toBe(401);
  });

  it("checks the HMAC signature when a signing secret is set", async () => {
    const sign = async (timestamp: number, text: string) => {
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw", encoder.encode("signing"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
      );
      const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${text}`));
      const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return `t=${timestamp},v1=${hex}`;
    };
    const status = async (signature: string, overrides: Partial<Env> = {}) =>
      (
        await post(
          body,
          { Authorization: "webhook-secret", "X-RevenueCat-Webhook-Signature": signature },
          { REVENUECAT_SIGNING_SECRET: "signing", ...overrides },
        )
      ).status;
    const now = Math.floor(Date.now() / 1000);

    expect(await status(await sign(now, body))).toBe(200);
    expect(await status(await sign(now, body), { REVENUECAT_WEBHOOK_SECRET: undefined })).toBe(200);
    expect(await status(await sign(now, `${body} `))).toBe(401);
    expect(await status(await sign(now - 600, body))).toBe(401);
    expect(await status("")).toBe(401);
  });

  it("rejects bodies that are not RevenueCat events", async () => {
    const auth = { Authorization: "webhook-secret" };
    for (const bad of ["not json", "null", "{}", '{"event":{}}']) {
      expect((await post(bad, auth)).status).toBe(400);
    }
  });
});

describe("subscriptions", () => {
  it("unlocks access and gives credits on purchase", async () => {
    expect(await send(event("INITIAL_PURCHASE"))).toBe("processed");
    expect(await user()).toMatchObject({
      active: true,
      entitlements: ["pro"],
      credits: { total: 1000, subscription: 1000, purchased: 0 },
      subscriptions: [{ status: "active", will_renew: true, product_id: "monthly" }],
    });
  });

  it("applies the same event only once, even in parallel", async () => {
    const purchase = event("INITIAL_PURCHASE");
    const results = await Promise.all([1, 2, 3].map(() => send(purchase, { RENEWAL_CREDITS: "add" })));
    expect(results.sort()).toEqual(["duplicate", "duplicate", "processed"]);
    expect((await user()).credits.total).toBe(1000);
  });

  it("gives trial credits during a trial, then the full amount", async () => {
    await send(event("INITIAL_PURCHASE", { period_type: "TRIAL" }));
    expect((await user()).credits.total).toBe(50);
    await send(event("RENEWAL", { period_type: "NORMAL" }));
    expect((await user()).credits.total).toBe(1000);
  });

  it("resets or carries over unused credits on renewal", async () => {
    await send(event("INITIAL_PURCHASE"));
    await spend(400);
    await send(event("RENEWAL"));
    expect((await user()).credits.total).toBe(1000);
    await send(event("RENEWAL"), { RENEWAL_CREDITS: "add" });
    expect((await user()).credits.total).toBe(2000);
  });

  it("keeps access and credits after a cancellation, until expiration", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(event("CANCELLATION", { cancel_reason: "UNSUBSCRIBE" }));
    expect(await user()).toMatchObject({
      active: true, credits: { total: 1000 }, subscriptions: [{ status: "cancelled", will_renew: false }],
    });
    await send(event("UNCANCELLATION"));
    expect(await user()).toMatchObject({ credits: { total: 1000 }, subscriptions: [{ status: "active", will_renew: true }] });
    await send(event("EXPIRATION"));
    expect(await user()).toMatchObject({ active: false, entitlements: [], credits: { total: 0 } });
  });

  it("keeps access while paused or in a billing grace period", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(event("SUBSCRIPTION_PAUSED"));
    expect((await user()).active).toBe(true);
    await send(event("BILLING_ISSUE", { expiration_at_ms: start - DAY, grace_period_expiration_at_ms: start + DAY }));
    expect(await user()).toMatchObject({ active: true, subscriptions: [{ status: "billing_issue" }] });
  });

  it("removes access and credits on refund and restores them when the refund is reversed", async () => {
    await send(event("INITIAL_PURCHASE", { transaction_id: "t" }));
    await spend(300);
    await send(event("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", transaction_id: "t" }));
    expect(await user()).toMatchObject({ active: false, credits: { total: 0 } });
    await send(event("REFUND_REVERSED", { transaction_id: "t" }));
    expect(await user()).toMatchObject({ active: true, credits: { total: 700 } });
  });

  it("does not give credits for a product change until the new plan starts", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(event("PRODUCT_CHANGE", { new_product_id: "yearly" } as Partial<RevenueCatEvent>));
    expect(await user()).toMatchObject({ credits: { total: 1000 }, subscriptions: [{ product_id: "monthly" }] });
    await send(event("RENEWAL", { product_id: "yearly" }));
    expect(await user()).toMatchObject({ credits: { total: 12000 }, subscriptions: [{ product_id: "yearly" }] });
  });

  it("ignores the effect of an older event that arrives late", async () => {
    const purchase = event("INITIAL_PURCHASE");
    const expiration = event("EXPIRATION");
    const renewal = event("RENEWAL");
    await send(purchase);
    await send(renewal);
    await send(expiration);
    expect(await user()).toMatchObject({ active: true, credits: { total: 1000 } });
  });

  it("keeps credits when one of two subscriptions ends", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(event("INITIAL_PURCHASE", { product_id: "yearly", original_transaction_id: "sub-2" }));
    await send(event("EXPIRATION"));
    expect(await user()).toMatchObject({ active: true, credits: { total: 12000 } });
  });

  it("allows a short delay before a renewing subscription is treated as over", async () => {
    await send(event("INITIAL_PURCHASE", { expiration_at_ms: start - 1000 }));
    expect((await user()).active).toBe(true);
    await send(event("CANCELLATION", { cancel_reason: "UNSUBSCRIBE", expiration_at_ms: start - 1000 }));
    expect((await user()).active).toBe(false);
  });

  it("gives temporary access and replaces it with the real purchase", async () => {
    await send({ id: "tmp", type: "TEMPORARY_ENTITLEMENT_GRANT", event_timestamp_ms: start, app_user_id: "alice" });
    expect((await user()).active).toBe(true);
    await send(event("INITIAL_PURCHASE"));
    expect((await user()).subscriptions).toHaveLength(1);
  });

  it("uses new credit amounts from the database without a deploy", async () => {
    await send(event("INITIAL_PURCHASE"));
    await bindings.DB.prepare("UPDATE rc_products SET credits = 1500 WHERE product_id = 'monthly'").run();
    await send(event("RENEWAL"));
    expect((await user()).credits.total).toBe(1500);
  });

  it("gives the full amount during a trial when no trial amount is set", async () => {
    await send(event("INITIAL_PURCHASE", { product_id: "yearly", period_type: "TRIAL" }));
    expect((await user()).credits.total).toBe(12000);
  });

  it("unlocks access for a product with no credits configured", async () => {
    await send(event("INITIAL_PURCHASE", { product_id: "unknown" }));
    expect(await user()).toMatchObject({ active: true, credits: { total: 0 } });
  });
});

describe("one-time purchases", () => {
  it("keeps bought credits when a subscription renews or expires", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(pack("NON_RENEWING_PURCHASE", { quantity: 2 }));
    await send(event("RENEWAL"));
    expect((await user()).credits).toEqual({ total: 1200, subscription: 1000, purchased: 200 });
    await send(event("EXPIRATION"));
    expect(await user()).toMatchObject({ active: false, credits: { total: 200 } });
  });

  it("takes back only what is left of a refunded pack, and gives the same back on reversal", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(pack("NON_RENEWING_PURCHASE"));
    await spend(1030);
    await send(pack("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT" }));
    expect(await user()).toMatchObject({ active: true, credits: { total: 0 } });
    await send(pack("REFUND_REVERSED"));
    expect((await user()).credits.purchased).toBe(70);
  });

  it("treats a purchase with an entitlement as lifetime access", async () => {
    await send(pack("NON_RENEWING_PURCHASE", { entitlement_ids: ["pro"] }));
    expect(await user()).toMatchObject({ active: true, entitlements: ["pro"] });
    await send(pack("CANCELLATION", { entitlement_ids: ["pro"], cancel_reason: "CUSTOMER_SUPPORT" }));
    expect((await user()).active).toBe(false);
  });
});

describe("customer identity", () => {
  const anonymous = "$RCAnonymousID:abc";

  it("moves an anonymous purchase to the real user ID once it is known", async () => {
    await send(pack("NON_RENEWING_PURCHASE", { app_user_id: anonymous, original_app_user_id: anonymous, aliases: [anonymous] }));
    expect((await user(anonymous)).credits.total).toBe(100);
    await send(event("INITIAL_PURCHASE", { app_user_id: anonymous, original_app_user_id: anonymous, aliases: [anonymous, "alice"] }));
    expect((await user()).credits).toEqual({ total: 1100, subscription: 1000, purchased: 100 });
    expect((await user(anonymous)).credits.total).toBe(0);
  });

  it("moves everything to the new owner on transfer, once", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(pack("NON_RENEWING_PURCHASE"));
    const transfer: RevenueCatEvent = {
      id: "transfer", type: "TRANSFER", event_timestamp_ms: start + 1000,
      transferred_from: ["alice"], transferred_to: [anonymous, "bob"],
    };
    expect(await send(transfer)).toBe("processed");
    expect(await send(transfer)).toBe("duplicate");
    expect(await user("bob")).toMatchObject({ active: true, credits: { total: 1100 } });
    expect(await user("alice")).toMatchObject({ active: false, credits: { total: 0 } });
  });
});

describe("events that change nothing", () => {
  it("acknowledges test events, unknown types and events without a user", async () => {
    expect(await send(event("TEST"))).toBe("ignored");
    expect(await send(event("SOMETHING_NEW"))).toBe("ignored");
    expect(await send(event("RENEWAL", { app_user_id: null, original_app_user_id: null, aliases: null }))).toBe("ignored");
  });

  it("can ignore sandbox purchases", async () => {
    const sandbox = event("INITIAL_PURCHASE", { environment: "SANDBOX" });
    expect(await send(sandbox, { ACCEPT_SANDBOX: "false" })).toBe("ignored");
    expect(await send(sandbox)).toBe("processed");
  });
});

describe("spending credits", () => {
  it("uses plan credits before bought ones", async () => {
    await send(event("INITIAL_PURCHASE"));
    await send(pack("NON_RENEWING_PURCHASE"));
    const response = await spend(1050);
    expect(await response.json()).toEqual({ credits: { total: 50, subscription: 0, purchased: 50 } });
  });

  it("never goes below zero, even with parallel requests", async () => {
    await send(pack("NON_RENEWING_PURCHASE"));
    const statuses = await Promise.all([1, 2, 3].map(async () => (await spend(40)).status));
    expect(statuses.sort()).toEqual([200, 200, 402]);
    expect((await user()).credits.total).toBe(20);
  });

  it("rejects amounts that are not positive whole numbers", async () => {
    for (const amount of [0, -5, 1.5, "10", null]) expect((await spend(amount)).status).toBe(400);
  });
});
