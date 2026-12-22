export interface Env {
  DB: D1Database;
  RENEWAL_CREDITS?: string;
  ACCEPT_SANDBOX?: string;

  /** The authorization header value set on the webhook in RevenueCat. */
  REVENUECAT_WEBHOOK_SECRET?: string;
  /** Optional: the signing secret RevenueCat shows when HMAC signing is turned on. */
  REVENUECAT_SIGNING_SECRET?: string;
  /** Protects the /v1 endpoints your own backend calls. */
  API_SECRET?: string;
}
