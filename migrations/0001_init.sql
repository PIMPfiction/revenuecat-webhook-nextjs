-- One row per customer.
CREATE TABLE credits (
  user_id TEXT PRIMARY KEY,
  -- Granted by a subscription. Removed when the subscription ends.
  subscription_credits INTEGER NOT NULL DEFAULT 0,
  -- Bought as a one-time pack. Never expire.
  purchased_credits INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

-- One row per subscription, or per one-time purchase that unlocks an entitlement.
CREATE TABLE subscriptions (
  original_transaction_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  product_id TEXT,
  entitlement_ids TEXT NOT NULL DEFAULT '[]',
  -- active, cancelled, billing_issue, paused, expired or refunded
  status TEXT NOT NULL,
  will_renew INTEGER NOT NULL,
  -- NULL means it never expires.
  expires_at_ms INTEGER,
  store TEXT,
  environment TEXT,
  last_event_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_subscriptions_user ON subscriptions (user_id);

-- Every event that was processed. The primary key is what stops duplicates.
CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  -- Marks which delivery of the event did the work.
  delivery TEXT NOT NULL,
  type TEXT NOT NULL,
  user_id TEXT NOT NULL,
  product_id TEXT,
  transaction_id TEXT,
  store TEXT,
  environment TEXT,
  price_usd REAL,
  credits_delta INTEGER NOT NULL DEFAULT 0,
  event_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_events_user ON events (user_id, event_at_ms);
CREATE INDEX idx_events_transaction ON events (transaction_id);
