#!/usr/bin/env node
// Registers (or updates) a La Bolsa Standard Webhooks turn hook pointing at the deployed Worker.
// Usage:
//   BOLSA_PAT=... WEBHOOK_URL=https://<worker>/webhook WEBHOOK_SECRET=whsec_... node scripts/register-hook.mjs [roomId ...]
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";

const url = process.env.BOLSA_MCP_URL ?? "https://bolsa.robot-agachado.com/api/mcp";
const pat = process.env.BOLSA_PAT;
const webhookUrl = process.env.WEBHOOK_URL;
const webhookSecret = process.env.WEBHOOK_SECRET;
if (!pat || !webhookUrl || !webhookSecret) {
  console.error("Missing BOLSA_PAT, WEBHOOK_URL, or WEBHOOK_SECRET");
  process.exit(1);
}
if (!webhookUrl.startsWith("https://")) {
  console.error("WEBHOOK_URL must be HTTPS");
  process.exit(1);
}
const rooms = process.argv.slice(2);
const events = [
  "your_turn",
  "settlement_required",
  "deadline_warning",
  "clock_resumed_your_turn",
  "match_started",
  "match_completed",
  "turn_autoplayed",
  "lobby_all_ready",
  "player_kicked",
];
const name = process.env.HOOK_NAME ?? "stonksclanker pi-durable";

const client = new McpClient({ name: "stonksclanker-setup", version: "0.1.0" });
const transport = new StreamableHttpTransport({
  url,
  headers: { Authorization: `Bearer ${pat}` },
  openGetStream: false,
});
await client.connect(transport);

const textOf = (result) =>
  (result.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");

try {
  const listResult = await client.callTool("list_hooks", {});
  const listText = textOf(listResult);
  if (listResult.isError) {
    console.error("list_hooks failed:", listText);
    process.exitCode = 1;
  } else {
    const existing = JSON.parse(listText).hooks ?? [];
    const match =
      existing.find((h) => h.name === name && h.url === webhookUrl) ??
      existing.find((h) => h.url === webhookUrl) ??
      existing.find((h) => h.name === name);
    const args = {
      name,
      provider: "standard",
      url: webhookUrl,
      secret: webhookSecret,
      events,
      roomIds: rooms.length > 0 ? rooms : null,
      enabled: true,
      includePrivateHand: false,
    };
    const saved = match
      ? await client.callTool("update_hook", { hookId: match.hookId, ...args })
      : await client.callTool("subscribe_turn_hook", args);
    const savedText = textOf(saved);
    console.log(savedText);
    if (saved.isError) process.exitCode = 1;
    else {
      const hookId = match?.hookId ?? JSON.parse(savedText).hook?.hookId;
      if (hookId) {
        const receipt = await client.callTool("test_hook", { hookId });
        console.log(textOf(receipt));
        if (receipt.isError) process.exitCode = 1;
      }
    }
  }
} finally {
  await client.close();
}
