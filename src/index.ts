import { getCustomer, handleWebhook, spendCredits, type RevenueCatEnv } from "./revenuecat";
import { hasSecret } from "./revenuecat/auth";

export interface Env extends RevenueCatEnv {
  /** Your own backend sends this to use the /v1 endpoints. */
  API_SECRET?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      console.error(error);
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/" && request.method === "GET") {
    return Response.json({ service: "revenuecat-webhook", status: "ok" });
  }
  if (pathname === "/webhooks/revenuecat") return handleWebhook(request, env);

  const match = /^\/v1\/users\/([^/]+)(\/spend)?$/.exec(pathname);
  if (!match?.[1]) return Response.json({ error: "Not found" }, { status: 404 });

  if (!env.API_SECRET) return Response.json({ error: "API_SECRET is not configured" }, { status: 503 });
  if (!(await hasSecret(request, env.API_SECRET))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let userId: string;
  try {
    userId = decodeURIComponent(match[1]);
  } catch {
    return Response.json({ error: "Invalid user ID" }, { status: 400 });
  }

  // GET /v1/users/:id
  if (!match[2]) {
    if (request.method !== "GET") return Response.json({ error: "Use GET" }, { status: 405 });
    return Response.json(await getCustomer(env, userId));
  }

  // POST /v1/users/:id/spend with {"amount": 10}
  if (request.method !== "POST") return Response.json({ error: "Use POST" }, { status: 405 });
  const amount = ((await request.json().catch(() => null)) as { amount?: unknown } | null)?.amount;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    return Response.json({ error: "amount must be a positive whole number" }, { status: 400 });
  }
  const credits = await spendCredits(env, userId, amount);
  return credits
    ? Response.json({ credits })
    : Response.json({ error: "Not enough credits" }, { status: 402 });
}
