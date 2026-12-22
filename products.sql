-- Your RevenueCat product IDs and the credits each one gives.
-- Edit the rows, then run: npm run products
-- Run it again any time to add products or change amounts. No deploy needed.
--
-- trial_credits is the amount during a free trial. NULL gives the full amount.
-- Google Play subscriptions use 'subscription_id:base_plan_id' as the product ID.

INSERT INTO rc_products (product_id, credits, trial_credits) VALUES
  ('weekly_plan',      250,  NULL),
  ('monthly_plan',    1000,    50),
  ('yearly_plan',    12000,    50),
  ('credits_100',      100,  NULL)
ON CONFLICT (product_id) DO UPDATE SET
  credits = excluded.credits,
  trial_credits = excluded.trial_credits;
