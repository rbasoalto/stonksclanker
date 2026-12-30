import type { LaBolsaWebhookEvent } from "./webhook.js";

const ACTION_EVENTS = new Set([
  "your_turn",
  "settlement_required",
  "deadline_warning",
  "clock_resumed_your_turn",
]);

const IGNORED_EVENTS = new Set([
  "match_completed",
  "lobby_all_ready",
  "room_closed",
  "chat_message",
]);

export function shouldWakeForWebhook(event: LaBolsaWebhookEvent): boolean {
  return !IGNORED_EVENTS.has(event.event.kind);
}

export function pollFingerprint(items: unknown[]): string {
  const parts = items.map((item) => {
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const roomId = typeof record.roomId === "string" ? record.roomId : "";
      const kind =
        typeof record.kind === "string"
          ? record.kind
          : typeof record.action === "string"
            ? record.action
            : typeof record.type === "string"
              ? record.type
              : "";
      const revision =
        typeof record.revision === "number" || typeof record.revision === "string"
          ? String(record.revision)
          : "";
      if (roomId || kind || revision) {
        return `${roomId}:${kind}:${revision}`;
      }
    }
    return JSON.stringify(item);
  });
  return parts.sort().join("|");
}

export function eventPrompt(event: LaBolsaWebhookEvent, nowIso = new Date().toISOString()): string {
  const kind = event.event.kind;
  const summary = event.event.summary;
  const header = `[La Bolsa webhook] kind=${kind} roomId=${event.event.roomId} seq=${event.event.seq} eventId=${event.event.eventId} receivedAt=${nowIso} summary=${JSON.stringify(summary)}`;
  const detail = `event=${JSON.stringify(event.event)} clock=${JSON.stringify(event.clock ?? null)} offHours=${String(event.offHours ?? false)}`;

  if (kind === "settlement_required") {
    return `${header}\n${detail}\nA crash settlement is required. Call get_room_state for the room, inspect mustSettleCrashes, settle crashes first with execute_command ({ type: "settle-crashes", order: [...] }), then check whether it is also your turn to play. Do not write if no settlement is pending and it is not your turn.`;
  }
  if (ACTION_EVENTS.has(kind)) {
    return `${header}\n${detail}\nThis event requires action. Call get_room_state for the room, follow the TURN WORKFLOW, simulate your chosen line (you may use codemode to count cards, compute odds, and batch simulate_turn), execute it, and then report a one-line summary. Do not write if state shows it is no longer your turn and no crash settlement is pending.`;
  }
  if (kind === "match_started") {
    return `${header}\n${detail}\nA match started. Call get_room_state to confirm variants and turn order. Do not act out of turn. If you can safely prepare a valid timeout_only pre-queue (simulate it first), you may set one as a fallback; then report a one-line summary.`;
  }
  return `${header}\n${detail}\nInspect the room with get_room_state only if needed, then report briefly. Do not write unless it is genuinely your turn or a crash settlement is required.`;
}

function truncateText(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export interface SummarizedNestedCall {
  name: string;
  args: string;
  status: string;
  durationMs?: number;
  error?: string;
}

export function summarizeEntry(entry: {
  id: unknown;
  kind: string;
  model?: readonly unknown[];
}): Record<string, unknown> {
  const messages = (entry.model ?? []) as Array<Record<string, unknown>>;
  const first = messages[0];
  if (!first) {
    return { id: String(entry.id), kind: entry.kind };
  }

  const role = typeof first.role === "string" ? first.role : entry.kind;
  const timestamp = typeof first.timestamp === "number" ? first.timestamp : null;
  const content = first.content;

  let text = "";
  let thinking = "";
  const toolCalls: Array<{ name: string; arguments: unknown }> = [];

  if (typeof content === "string") {
    text = truncateText(content);
  } else if (Array.isArray(content)) {
    const textParts: string[] = [];
    const thinkParts: string[] = [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkParts.push(block.thinking);
      } else if (block.type === "toolCall") {
        toolCalls.push({
          name: typeof block.name === "string" ? block.name : "tool",
          arguments: block.arguments ?? null,
        });
      }
    }
    text = truncateText(textParts.join("\n"));
    thinking = truncateText(thinkParts.join("\n"), 1200);
  }

  const nestedCalls: SummarizedNestedCall[] = [];
  const details = first.details;
  if (details && typeof details === "object" && Array.isArray((details as { calls?: unknown }).calls)) {
    for (const call of (details as { calls: unknown[] }).calls) {
      if (!call || typeof call !== "object") continue;
      const rec = call as Record<string, unknown>;
      if (typeof rec.name !== "string") continue;
      nestedCalls.push({
        name: rec.name,
        args: typeof rec.args === "string" ? truncateText(rec.args, 300) : "",
        status: typeof rec.status === "string" ? rec.status : "ok",
        ...(typeof rec.durationMs === "number" ? { durationMs: rec.durationMs } : {}),
        ...(typeof rec.error === "string" ? { error: truncateText(rec.error, 300) } : {}),
      });
    }
  }

  const stopReason = typeof first.stopReason === "string" ? first.stopReason : undefined;
  const errorMessage =
    typeof first.errorMessage === "string" && first.errorMessage.trim().length > 0
      ? truncateText(first.errorMessage.trim())
      : undefined;
  const provider = typeof first.provider === "string" ? first.provider : undefined;
  const model = typeof first.model === "string" ? first.model : undefined;
  const isError =
    first.isError === true ||
    stopReason === "error" ||
    Boolean(errorMessage);

  return {
    id: String(entry.id),
    kind: entry.kind,
    role,
    timestamp,
    ...(typeof first.toolName === "string" ? { toolName: first.toolName } : {}),
    ...(isError ? { isError: true } : typeof first.isError === "boolean" ? { isError: first.isError } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(text ? { text } : {}),
    ...(thinking ? { thinking } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(nestedCalls.length > 0 ? { nestedCalls } : {}),
  };
}

