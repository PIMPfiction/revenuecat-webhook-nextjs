export interface Product {
  /** Credits per paid period for a subscription, or per purchase for a one-time pack. */
  credits: number;
  /** Credits during a free trial. Leave out to give the full amount. */
  trialCredits?: number;
}

/**
 * Your RevenueCat product IDs and the credits each one gives.
 *
 * Google Play subscriptions use "subscription_id:base_plan_id".
 * Products missing here still unlock access, they just give no credits.
 */
export const PRODUCTS: Record<string, Product> = {
  weekly_plan: { credits: 250 },
  monthly_plan: { credits: 1000, trialCredits: 50 },
  "premium:monthly": { credits: 1000 },
  yearly_plan: { credits: 12000 },
  credits_100: { credits: 100 },
};
