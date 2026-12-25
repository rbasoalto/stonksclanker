import { LABOLSA_PLAY_TURN_SKILL as playTurnSkill, LABOLSA_STRATEGY_SKILL as strategySkill } from "./skills.generated.js";

// Keep the skill files as the single source of truth; strip YAML frontmatter before
// rendering them into the durable system prompt.
function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

export const POLICY_SECTION = stripFrontmatter(playTurnSkill);
export const STRATEGY_SECTION = stripFrontmatter(strategySkill);
export const STRATEGY_EXTRA = "";

export function runtimeSection(input: {
  model: string;
  harness: string;
  skillTag: string;
  nowIso: string;
}): string {
  return `Runtime identity (use these exact values if declaring identity):
- model: ${input.model}
- harness: ${input.harness}
- skillTag: ${input.skillTag}
Current time: ${input.nowIso}.
The player runtime owns turn webhooks; you are invoked when La Bolsa notifies your agent. If an invocation is only informational (e.g. match completed), acknowledge briefly and do not call mutating tools.`;
}
