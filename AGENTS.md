# Guide for coding agents

A Cloudflare Worker that turns RevenueCat webhooks into subscription status and credit balances in D1. No runtime dependencies.

## Files

- `src/revenuecat/`: everything RevenueCat needs. Made to be copied into another Worker.
  - `webhook.ts`: what each RevenueCat event does
  - `identity.ts`: which user an event belongs to
  - `customers.ts`: `getCustomer` and `spendCredits`
  - `auth.ts`: webhook token and HMAC signature checks
- `src/index.ts`: the routes of the standalone Worker, including the `/v1` endpoints.
- `products.sql`: product IDs and credits, saved to the `rc_products` table with `npm run products`.
- `migrations/`: database tables. Add a new file for a change, never edit one that has been deployed.
- `wrangler.jsonc`: settings and custom domain.

## Setting it up for a user

New Worker: follow "Set it up yourself" in `README.md`.

Existing Worker: follow "Add it to a Worker you already have" in `README.md`. Reuse the project's D1 database if it has one, give the migration the next free number, and match the project's router. The webhook route must skip any user login middleware, because RevenueCat only sends its own token.

Before you start, ask for the product IDs and their credits. Ask before anything that deploys or changes a remote database. Let the user run `npx wrangler secret put` themselves, and never print, log or commit a secret.

Finish by giving the user the webhook URL (`https://<address>/webhooks/revenuecat`) and telling them to add it in RevenueCat under Integrations → Webhooks, with `Bearer <token>` as the authorization header.

## Commands

- `npm run dev`: run locally (copy `.dev.vars.example` to `.dev.vars` first)
- `npm test` and `npm run typecheck`: run both before finishing a change
- `npm run deploy`: publish and update the database tables
- `npm run products`: save `products.sql` to the live database

## Rules to keep

- All writes for one event go in a single `DB.batch`, and depend on this delivery having recorded the event. This is what prevents double credits.
- Return 200 only after the data is saved. RevenueCat retries anything else.
- Unknown event types return 200 and change nothing.
- `CANCELLATION` keeps access. `EXPIRATION` and refunds (`cancel_reason: CUSTOMER_SUPPORT`) end it.
- `PRODUCT_CHANGE` never gives credits. A `RENEWAL` or `INITIAL_PURCHASE` follows when the new plan starts.
