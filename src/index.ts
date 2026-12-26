import { BolsaControlPlane } from "./control-plane.js";
import type { Env } from "./env.js";
import { TablePlayer } from "./table-player.js";
import { parseWebhookEvent, verifyStandardWebhook } from "./webhook.js";

export { BolsaControlPlane, TablePlayer };

function json(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorizedAdmin(request: Request, env: Env): { ok: true } | { ok: false; response: Response } {
  if (!env.ADMIN_TOKEN) {
    return { ok: false, response: json({ error: "ADMIN_TOKEN is not configured" }, { status: 503 }) };
  }
  const auth = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${env.ADMIN_TOKEN}`;
  if (!timingSafeEqualString(auth, expected)) {
    return { ok: false, response: json({ error: "unauthorized" }, { status: 401 }) };
  }
  return { ok: true };
}

function getControlPlaneStub(env: Env): DurableObjectStub {
  const id = env.CONTROL_PLANE.idFromName("global");
  return env.CONTROL_PLANE.get(id);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "stonksclanker" });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      if (!env.WEBHOOK_SECRET) {
        return json({ error: "WEBHOOK_SECRET is not configured" }, { status: 503 });
      }
      const rawBody = await request.text();
      const valid = await verifyStandardWebhook(rawBody, request.headers, env.WEBHOOK_SECRET);
      if (!valid) return json({ error: "invalid webhook signature" }, { status: 401 });
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return json({ error: "invalid json" }, { status: 400 });
      }
      const parsed = parseWebhookEvent(body);
      if (!parsed) return json({ error: "invalid webhook payload" }, { status: 400 });

      const headers = new Headers({ "content-type": "application/json" });
      const webhookId = request.headers.get("webhook-id");
      if (webhookId) headers.set("x-webhook-delivery-id", webhookId);

      const stub = getControlPlaneStub(env);
      return stub.fetch(
        new Request("https://do/webhook", {
          method: "POST",
          headers,
          body: JSON.stringify(parsed),
        }),
      );
    }

    const isAdminRoute =
      url.pathname === "/admin" ||
      url.pathname.startsWith("/admin/") ||
      (url.pathname === "/status" && request.method === "GET") ||
      (url.pathname === "/poll" && request.method === "POST") ||
      (url.pathname === "/trigger" && request.method === "POST");

    if (isAdminRoute) {
      const auth = isAuthorizedAdmin(request, env);
      if (!auth.ok) return auth.response;

      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const body = hasBody ? await request.text() : undefined;
      const stub = getControlPlaneStub(env);
      return stub.fetch(
        new Request(`https://do${url.pathname}${url.search}`, {
          method: request.method,
          headers: hasBody ? { "content-type": "application/json" } : undefined,
          body: hasBody && body ? body : undefined,
        }),
      );
    }

    return json({ error: "not found" }, { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const stub = getControlPlaneStub(env);
    const res = await stub.fetch(new Request("https://do/poll", { method: "POST" }));
    if (!res.ok) {
      console.error("scheduled poll failed", res.status, await res.text().catch(() => ""));
    }
  },
} satisfies ExportedHandler<Env>;
