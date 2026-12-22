# RevenueCat Webhook Backend for Cloudflare Workers

This is a free, open-source backend that receives RevenueCat webhooks and keeps track of who is subscribed and how many credits they have left. It runs on Cloudflare Workers, stores its data in a Cloudflare D1 database, and goes live with `npm run deploy`.

Use it if your iOS, Android, Flutter or React Native app sells subscriptions or credits through RevenueCat and your backend needs to know what each user has paid for. It suits AI apps and any app that limits usage by plan.

**What it does**

- Unlocks and removes access as people subscribe, renew, cancel, expire or get a refund
- Gives credits with each plan and each one-time credit pack
- Keeps bought credits separate, so they stay when a subscription ends
- Counts every purchase once, even when RevenueCat sends the same event twice
- Moves a customer's purchases when they switch accounts
- Gives your own backend two simple endpoints: check a user, and spend credits

## Deploy it

You need [Node.js](https://nodejs.org) 22 or newer, a free [Cloudflare account](https://dash.cloudflare.com/sign-up), and a RevenueCat plan that [includes webhooks](https://www.revenuecat.com/docs/integrations/webhooks).

**1. Get the code**

```bash
git clone https://github.com/PIMPfiction/revenuecat-webhook-cloudflare-workers.git
cd revenuecat-webhook-cloudflare-workers
npm install
```

**2. Add your products**

Open [`src/products.ts`](src/products.ts) and replace the examples with your RevenueCat product IDs and the credits each one gives.

```ts
export const PRODUCTS = {
  monthly_plan: { credits: 1000, trialCredits: 50 },
  credits_100: { credits: 100 },
};
```

**3. Go live**

```bash
npx wrangler login
npm run deploy
```

The first deploy also creates the database. Keep the address it prints. It looks like `https://revenuecat-webhook.your-name.workers.dev`.

**4. Set two passwords**

Create two different long random values, for example with `openssl rand -hex 32`. Each command below asks for one.

```bash
npx wrangler secret put REVENUECAT_WEBHOOK_SECRET
npx wrangler secret put API_SECRET
```

**5. Connect RevenueCat**

In RevenueCat, open your project, go to **Integrations → Webhooks** and add a new configuration:

| Field | Value |
| --- | --- |
| Webhook URL | `https://revenuecat-webhook.your-name.workers.dev/webhooks/revenuecat` |
| Authorization header | The `REVENUECAT_WEBHOOK_SECRET` value |

Send a test event from the same page. A `200` response means everything is connected.

## Use it from your backend

Call these from your server, never from the app itself, because the `API_SECRET` must stay private. The user ID is the one your app gives RevenueCat.

**Check a user**

```bash
curl https://YOUR_ADDRESS/v1/users/USER_ID \
  -H "Authorization: Bearer YOUR_API_SECRET"
```

```json
{
  "user_id": "USER_ID",
  "active": true,
  "entitlements": ["pro"],
  "credits": { "total": 1100, "subscription": 1000, "purchased": 100 },
  "subscriptions": [
    {
      "product_id": "monthly_plan",
      "entitlements": ["pro"],
      "status": "active",
      "active": true,
      "will_renew": true,
      "expires_at": "2027-01-21T12:00:00.000Z",
      "store": "APP_STORE"
    }
  ]
}
```

**Spend credits**

```bash
curl -X POST https://YOUR_ADDRESS/v1/users/USER_ID/spend \
  -H "Authorization: Bearer YOUR_API_SECRET" \
  -d '{"amount": 10}'
```

This returns the new balance, or status `402` if the user does not have enough. Plan credits are used first, because they expire and bought credits do not.

## What happens on each RevenueCat event

| Event | Access | Credits |
| --- | --- | --- |
| `INITIAL_PURCHASE` | Unlocked | Plan credits given |
| `RENEWAL` | Extended | Reset to the plan amount, or added if you choose |
| `NON_RENEWING_PURCHASE` | Unlocked if the product has an entitlement | Bought credits added |
| `CANCELLATION` | Stays until the paid period ends | Kept |
| `CANCELLATION` after a refund | Removed | Unused credits from that purchase removed |
| `REFUND_REVERSED` | Restored | Removed credits returned |
| `UNCANCELLATION` | Renewal back on | No change |
| `EXPIRATION` | Removed | Plan credits removed, bought credits kept |
| `BILLING_ISSUE` | Stays during the grace period | No change |
| `SUBSCRIPTION_PAUSED` | Stays until the paid period ends | No change |
| `SUBSCRIPTION_EXTENDED` | Extended | No change |
| `PRODUCT_CHANGE` | Changes when the new plan starts | Given when the new plan starts |
| `TEMPORARY_ENTITLEMENT_GRANT` | Unlocked for up to 24 hours | No change |
| `TRANSFER` | Moves to the new account | Move to the new account |

Any other event is accepted and ignored.

## Settings

Change these in [`wrangler.jsonc`](wrangler.jsonc), then run `npm run deploy` again.

| Setting | Default | What it does |
| --- | --- | --- |
| `RENEWAL_CREDITS` | `reset` | `reset` starts each period with the plan's credits. `add` lets unused credits carry over. |
| `ACCEPT_SANDBOX` | `true` | Accepts test purchases. App Review and TestFlight use these, so leave it on unless you have a separate test server. |

For extra protection, turn on **HMAC webhook signing** in RevenueCat and save the signing secret it shows you:

```bash
npx wrangler secret put REVENUECAT_SIGNING_SECRET
```

## Run it on your computer

```bash
cp .dev.vars.example .dev.vars
npm run dev
```

Then send it a sample purchase:

```bash
curl http://localhost:8787/webhooks/revenuecat \
  -H "Authorization: Bearer local-webhook-secret" \
  -d '{"event": {"id": "test-1", "type": "INITIAL_PURCHASE", "event_timestamp_ms": 1766400000000, "app_user_id": "user-1", "product_id": "monthly_plan", "entitlement_ids": ["pro"], "original_transaction_id": "1000", "expiration_at_ms": 4102444800000}}'
```

`npm test` runs the tests, and `npm run logs` shows live events after you deploy.

## Questions

### How do I sync RevenueCat subscriptions to my own database?

Point a RevenueCat webhook at a server that saves each event. This project is that server. It keeps the current subscription, entitlements and credits of every customer in a database you own.

### How do I add usage credits to a RevenueCat subscription?

List your product IDs and their credits in `src/products.ts`. Credits are given on every purchase and renewal, and your backend deducts them with the `/spend` endpoint.

### How much does it cost to run?

The code is free. Cloudflare's [free plan](https://developers.cloudflare.com/workers/platform/pricing/) includes 100,000 requests a day and a database, so a small app can run at no cost. RevenueCat decides which of its own plans include webhooks.

### Should a user lose access when they cancel?

No. In RevenueCat, `CANCELLATION` means automatic renewal was turned off. The customer has paid until the end of the period, so access ends at `EXPIRATION`. A refund is the exception and ends access immediately.

### Can the same purchase give credits twice?

No. RevenueCat can send an event more than once. Each event has its own ID, and this server applies an ID only once.

### What if the server is down when an event arrives?

RevenueCat tries again up to five times over about 80 minutes. After that, you can resend the event from the RevenueCat dashboard.

### Do I need Firebase, or a specific login system?

No. Any user ID works, including Firebase Auth and Supabase IDs. Give RevenueCat your user ID **before** the purchase, with `Purchases.logIn(userId)`, so credits reach the right person immediately.

### When should I use this instead of RevenueCat's Virtual Currency?

[Virtual Currency](https://www.revenuecat.com/docs/offerings/virtual-currency) keeps balances inside RevenueCat. Use this project when you want balances and purchase history in your own database, with rules you can change.

### Can I use it in a commercial app?

Yes. It is released under the [MIT License](LICENSE).

## Contributing

Issues and pull requests are welcome. Please run `npm test` and `npm run typecheck` first.

This is a community project and is not affiliated with RevenueCat or Cloudflare.
