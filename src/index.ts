import { BolsaPlayer, type Env } from "./agent.js";
import { parseWebhookEvent, verifyStandardWebhook } from "./webhook.js";

export { BolsaPlayer };

function json(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = env.BOLSA_PLAYER.idFromName("player");
    const stub = env.BOLSA_PLAYER.get(id);

    if (url.pathname === "/health") {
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
      return stub.fetch(
        new Request("https://do/webhook", {
          method: "POST",
          headers,
          body: JSON.stringify(parsed),
        }),
      );
    }

    const isAdminPost =
      request.method === "POST" &&
      (url.pathname === "/trigger" ||
        url.pathname === "/poll" ||
        url.pathname === "/reset" ||
        url.pathname === "/abort");
    const isAdminGet = request.method === "GET" && url.pathname === "/status";

    if (isAdminPost || isAdminGet) {
      if (!env.ADMIN_TOKEN) return json({ error: "ADMIN_TOKEN is not configured" }, { status: 503 });
      const auth = request.headers.get("authorization") ?? "";
      const expected = `Bearer ${env.ADMIN_TOKEN}`;
      if (!timingSafeEqualString(auth, expected)) return json({ error: "unauthorized" }, { status: 401 });
      const body = request.method === "POST" ? await request.text() : undefined;
      return stub.fetch(
        new Request(`https://do${url.pathname}`, {
          method: request.method,
          headers: request.method === "POST" ? { "content-type": "application/json" } : undefined,
          body,
        }),
      );
    }

    return json({ error: "not found" }, { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const id = env.BOLSA_PLAYER.idFromName("player");
    const stub = env.BOLSA_PLAYER.get(id);
    const res = await stub.fetch(new Request("https://do/poll", { method: "POST" }));
    if (!res.ok) {
      console.error("scheduled poll failed", res.status, await res.text().catch(() => ""));
    }
  },
} satisfies ExportedHandler<Env>;
