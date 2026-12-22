# RevenueCat Webhook Backend for Cloudflare Workers

This is a free, open-source backend that receives RevenueCat webhooks and keeps track of who is subscribed and how many credits they have left. It runs on Cloudflare Workers and stores everything in your own Cloudflare D1 database.

Use it if your iOS, Android, Flutter or React Native app sells subscriptions or credits through RevenueCat and your backend needs to know what each user has paid for. It suits AI apps and any app that limits usage by plan.

**What it does**

- Unlocks and removes access as people subscribe, renew, cancel, expire or get a refund
- Gives credits with each plan and each one-time credit pack
- Keeps credit amounts in the database, so you can change them without deploying
- Keeps bought credits separate, so they stay when a subscription ends
- Counts every purchase once, even when RevenueCat sends the same event twice
- Accepts only requests that carry your secret token
- Runs on its own, or inside a Cloudflare Worker you already have

## Set it up with AI

Paste this into Claude Code, Cursor, Codex or another coding agent:

```text
Set up https://github.com/PIMPfiction/revenuecat-webhook-cloudflare-workers for my app.
Read its README.md and AGENTS.md first.

- If my current project is already a Cloudflare Worker, add the webhook to it.
  Otherwise clone the repository and deploy it as a new Worker.
- Ask me for my RevenueCat product IDs, the credits each one gives,
  and whether I want to use my own domain.
- Let me type the secret token myself. Do not print it or save it in a file.
- At the end, give me the exact webhook URL and the steps to add it in RevenueCat.
```

## Set it up yourself

You need [Node.js](https://nodejs.org) 22.19 or newer, a free [Cloudflare account](https://dash.cloudflare.com/sign-up), and a RevenueCat plan that [includes webhooks](https://www.revenuecat.com/docs/integrations/webhooks).

### 1. Deploy

```bash
git clone https://github.com/PIMPfiction/revenuecat-webhook-cloudflare-workers.git
cd revenuecat-webhook-cloudflare-workers
npm install
npx wrangler login
npm run deploy
```

This also creates the database. Keep the address it prints, which looks like `https://revenuecat-webhook.your-name.workers.dev`.

### 2. Add your products

Put your RevenueCat product IDs and their credits in [`products.sql`](products.sql):

```sql
('monthly_plan', 1000, 50),
('credits_100',   100, NULL)
```

The numbers are the credits for each period or purchase, and the credits during a free trial. Then save them to the database:

```bash
npm run products
```

To change an amount later, edit the file and run the command again. You can also edit the `rc_products` table in the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers/d1). Either way, the next purchase uses the new amount and you do not need to deploy.

### 3. Create your secret token

RevenueCat sends this token with every webhook, and the server rejects any request without it. Create a long random one:

```bash
openssl rand -hex 32
```

Then save it in Cloudflare. This command asks you to paste it:

```bash
npx wrangler secret put REVENUECAT_WEBHOOK_SECRET
```

### 4. Add the webhook in RevenueCat

1. Open your project in the [RevenueCat dashboard](https://app.revenuecat.com).
2. In the left menu, go to **Integrations → Webhooks** and choose **Add new configuration**.
3. Give it any name and fill in these fields:

   | Field | Value |
   | --- | --- |
   | Webhook URL | `https://YOUR_ADDRESS/webhooks/revenuecat` |
   | Authorization header | `Bearer YOUR_TOKEN`, with the token from step 3 |
   | Events to send | Both production and sandbox purchases |

4. Save it, then send a test event from the same page. A `200` response means it works. A `401` means the two tokens are different.

RevenueCat's own guides: [adding a webhook](https://www.revenuecat.com/docs/integrations/webhooks#registering-your-webhook-url), [the authorization header](https://www.revenuecat.com/docs/integrations/webhooks#authorization), [testing](https://www.revenuecat.com/docs/integrations/webhooks#testing).

In your app, call `Purchases.logIn(userId)` with your own user ID **before** the purchase, so credits reach the right person immediately.

## Use your own domain

If your domain is on Cloudflare, open [`wrangler.jsonc`](wrangler.jsonc), turn on the `routes` line with your address, and run `npm run deploy`:

```jsonc
"routes": [{ "pattern": "webhooks.example.com", "custom_domain": true }],
```

Cloudflare [sets up the address and certificate](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) for you. Your webhook URL becomes `https://webhooks.example.com/webhooks/revenuecat`.

## Add it to a Worker you already have

If your app's backend already runs on Cloudflare Workers, you do not need a second Worker just for RevenueCat.

1. Copy the [`src/revenuecat`](src/revenuecat) folder into your project's `src` folder.
2. Copy [`migrations/0001_init.sql`](migrations/0001_init.sql) into your own migrations and apply it. All its tables start with `rc_`, so they do not clash with yours.
3. Add one route:

   ```ts
   import { handleWebhook } from "./revenuecat";

   // Plain Worker
   if (url.pathname === "/webhooks/revenuecat") return handleWebhook(request, env);

   // Hono
   app.post("/webhooks/revenuecat", (c) => handleWebhook(c.req.raw, c.env));
   ```

4. Copy [`products.sql`](products.sql), put your products in it, and save them with `npx wrangler d1 execute DB --remote --file products.sql`.
5. Deploy as usual, then follow steps 3 and 4 above for the token and RevenueCat.

Your database binding should be called `DB`. If it has another name, pass `{ ...env, DB: env.YOUR_NAME }` instead of `env`.

Then use customers and credits directly in your code:

```ts
import { getCustomer, spendCredits } from "./revenuecat";

const customer = await getCustomer(env, userId);
if (!customer.active) return new Response("Please subscribe", { status: 402 });

const credits = await spendCredits(env, userId, 10);
if (!credits) return new Response("Not enough credits", { status: 402 });
```

## Use it from any other backend

If your backend runs somewhere else, it can ask over HTTPS. First create a second token, different from the webhook one:

```bash
npx wrangler secret put API_SECRET
```

Call these from your server, never from the app itself, because this token must stay private.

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

Change these in [`wrangler.jsonc`](wrangler.jsonc), then run `npm run deploy`.

| Setting | Default | What it does |
| --- | --- | --- |
| `RENEWAL_CREDITS` | `reset` | `reset` starts each period with the plan's credits. `add` lets unused credits carry over. |
| `ACCEPT_SANDBOX` | `true` | Accepts test purchases. App Review and TestFlight use these, so leave it on unless you have a separate test server. |

For extra protection, turn on [HMAC signing](https://www.revenuecat.com/docs/integrations/webhooks#enabling-hmac-signing) in RevenueCat and save the signing secret it shows you with `npx wrangler secret put REVENUECAT_SIGNING_SECRET`.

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

Save your product IDs and their credits in the `rc_products` table. Credits are given on every purchase and renewal, and your backend deducts them when they are used.

### Can I change credit amounts without deploying?

Yes. Amounts are stored in the database, so a change applies from the next purchase or renewal. Credits a customer already has do not change.

### How do I verify that a webhook really comes from RevenueCat?

Set an authorization header on the webhook in RevenueCat. RevenueCat sends it with every request, and this server answers `401` to anything without the right token. You can also turn on HMAC signing, which proves the message was not changed on the way.

### Do I need a separate Worker for RevenueCat webhooks?

No. Copy one folder and add one route to the Worker you already have.

### How much does it cost to run?

The code is free. Cloudflare's [free plan](https://developers.cloudflare.com/workers/platform/pricing/) includes 100,000 requests a day and a database, so a small app can run at no cost. RevenueCat decides which of its own plans include webhooks.

### Should a user lose access when they cancel?

No. In RevenueCat, `CANCELLATION` means automatic renewal was turned off. The customer has paid until the end of the period, so access ends at `EXPIRATION`. A refund is the exception and ends access immediately.

### Can the same purchase give credits twice?

No. RevenueCat can send an event more than once. Each event has its own ID, and this server applies an ID only once.

### What if the server is down when an event arrives?

RevenueCat tries again up to five times over about 80 minutes. After that, you can resend the event from the RevenueCat dashboard.

### Do I need Firebase, or a specific login system?

No. Any user ID works, including Firebase Auth and Supabase IDs, as long as you give RevenueCat the same one.

### Can I use it in a commercial app?

Yes. It is released under the [MIT License](LICENSE).

## Contributing

Issues and pull requests are welcome. Please run `npm test` and `npm run typecheck` first.

This is a community project and is not affiliated with RevenueCat or Cloudflare.
