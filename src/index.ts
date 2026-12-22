import { hasSecret } from "./auth";
import type { Env } from "./env";
import { getUser, spendCredits } from "./users";
import { handleWebhook } from "./webhook";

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

  if (pathname === "/webhooks/revenuecat") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleWebhook(request, env);
  }

  const match = /^\/v1\/users\/([^/]+)(\/spend)?$/.exec(pathname);
  if (match?.[1]) {
    if (!env.API_SECRET) return Response.json({ error: "API_SECRET is not configured" }, { status: 503 });
    if (!(await hasSecret(request, env.API_SECRET))) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    const method = match[2] ? "POST" : "GET";
    if (request.method !== method) return methodNotAllowed(method);
    let userId: string;
    try {
      userId = decodeURIComponent(match[1]);
    } catch {
      return Response.json({ error: "Invalid user ID" }, { status: 400 });
    }
    return match[2] ? spendCredits(env, userId, request) : getUser(env, userId);
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}

const methodNotAllowed = (allow: string) =>
  Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: allow } });
