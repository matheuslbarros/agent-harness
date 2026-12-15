import type { Session, Usage } from "@harness/core";

export interface Summary {
  readonly text: string;
  readonly usage: Usage;
}

/**
 * Asks the session's own model for a summary of the conversation so far. The request replays
 * the history with the same system prompt and tools, so it reads from the prompt cache and
 * each provider handles its own items (reasoning, compaction). Tool calls are ignored.
 */
export async function summarizeSession(session: Session, focus: string): Promise<Summary> {
  const turn = await session.provider.complete({
    system: session.systemPrompt,
    tools: session.tools,
    history: [...session.items, { type: "user", text: summaryRequest(focus) }],
    effort: session.effort,
    onText: () => {},
  });
  const text = turn.text.trim();
  if (text === "") throw new Error("The model didn't write a summary. Try /compact again.");
  return { text, usage: turn.usage };
}

export function summaryRequest(focus: string): string {
  const lines = [
    "Pause the task. This conversation is about to be replaced by a summary, so write one that lets you carry on without it. Don't call any tools; answer with the summary only.",
    "",
    "Include:",
    "- what the user wants, in their words where it matters",
    "- decisions made and why",
    "- files read or changed, with their paths",
    "- commands run and results that still matter",
    "- open questions and the next steps",
    "",
    "Leave out anything finished that won't matter again. Use short markdown, under 500 words.",
  ];
  if (focus !== "") {
    lines.push("", `The next task is: ${focus}. Keep what matters for it and drop the rest.`);
  }
  return lines.join("\n");
}

export interface CompactedFrom {
  readonly sessionId: string;
  /** The earlier session's log, relative to the workspace. */
  readonly log: string;
  readonly summary: string;
  readonly focus: string;
}

/** What goes in front of the first message of the new session. */
export function compactionIntro(from: CompactedFrom): string {
  const lines = [
    `[This conversation continues session ${from.sessionId}, which was compacted. Its full log is ${from.log}; read it only if the summary leaves out something you need.]`,
    "",
    "Summary of the earlier session:",
    from.summary,
  ];
  if (from.focus !== "") lines.push("", `Focus from now on: ${from.focus}`);
  lines.push("", "---", "");
  return lines.join("\n");
}
