import type { Env } from "./env";

/** How old a signed webhook request may be. RevenueCat signs every retry again. */
const SIGNATURE_TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();

/** Checks the Authorization header, with or without a "Bearer " prefix. */
export async function hasSecret(request: Request, secret: string): Promise<boolean> {
  const strip = (value: string) => value.trim().replace(/^bearer\s+/i, "");
  const [received, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(strip(request.headers.get("Authorization") ?? ""))),
    crypto.subtle.digest("SHA-256", encoder.encode(strip(secret))),
  ]);
  return crypto.subtle.timingSafeEqual(received, expected);
}

/** Checks RevenueCat's "t=<timestamp>,v1=<hmac>" signature against the raw body. */
export async function hasValidSignature(
  request: Request,
  body: ArrayBuffer,
  secret: string,
): Promise<boolean> {
  const header = request.headers.get("X-RevenueCat-Webhook-Signature") ?? "";
  const timestamp = /(?:^|,)\s*t=(\d+)/.exec(header)?.[1];
  const signature = /(?:^|,)\s*v1=([0-9a-f]{64})(?:,|$)/i.exec(header)?.[1];
  if (!timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.byteLength);
  signed.set(prefix);
  signed.set(new Uint8Array(body), prefix.length);

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret.trim()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = Uint8Array.from(signature.match(/../g)!, (hex) => parseInt(hex, 16));
  return crypto.subtle.verify("HMAC", key, bytes, signed);
}

/** Every secret that is configured must match. Returns an error response, or null when allowed. */
export async function rejectWebhook(
  request: Request,
  body: ArrayBuffer,
  env: Env,
): Promise<Response | null> {
  if (!env.REVENUECAT_WEBHOOK_SECRET && !env.REVENUECAT_SIGNING_SECRET) {
    console.error("Set REVENUECAT_WEBHOOK_SECRET before connecting RevenueCat");
    return Response.json({ error: "Webhook secret is not configured" }, { status: 503 });
  }
  const allowed =
    (!env.REVENUECAT_WEBHOOK_SECRET || (await hasSecret(request, env.REVENUECAT_WEBHOOK_SECRET))) &&
    (!env.REVENUECAT_SIGNING_SECRET ||
      (await hasValidSignature(request, body, env.REVENUECAT_SIGNING_SECRET)));
  return allowed ? null : Response.json({ error: "Unauthorized" }, { status: 401 });
}
