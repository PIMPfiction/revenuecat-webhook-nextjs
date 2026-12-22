# Guide for coding agents

A Cloudflare Worker that turns RevenueCat webhooks into subscription status and credit balances in D1. No runtime dependencies.

## Files

- `src/products.ts`: product IDs and credits. Most customisation happens here.
- `src/webhook.ts`: what each RevenueCat event does.
- `src/identity.ts`: which user an event belongs to.
- `src/users.ts`: the endpoints that check a user and spend credits.
- `src/auth.ts`: webhook secret, HMAC signature and API secret checks.
- `migrations/`: database tables. Add a new file for a change, never edit one that has been deployed.
- `wrangler.jsonc`: settings.

## Commands

- `npm run dev`: run locally (copy `.dev.vars.example` to `.dev.vars` first)
- `npm test` and `npm run typecheck`: run both before finishing a change
- `npm run deploy`: publish and update the database. Ask the user first.

## Rules to keep

- All writes for one event go in a single `DB.batch`, and depend on this delivery having recorded the event. This is what prevents double credits.
- Return 200 only after the data is saved. RevenueCat retries anything else.
- Unknown event types return 200 and change nothing.
- `CANCELLATION` keeps access. `EXPIRATION` and refunds (`cancel_reason: CUSTOMER_SUPPORT`) end it.
- `PRODUCT_CHANGE` never gives credits. A `RENEWAL` or `INITIAL_PURCHASE` follows when the new plan starts.
- Never commit secrets. Use `wrangler secret put` and `.dev.vars`.
