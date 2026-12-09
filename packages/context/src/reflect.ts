import type { Item, ModelProvider } from "@harness/core";
import { defineTool, lineDiff, toToolSpec } from "@harness/tools";
import { z } from "zod";
import { assertNoSecrets, MemoryError, type MemoryStore } from "./memory.ts";

/** One change the reflection pass suggests. Nothing is saved until the user approves it. */
export interface MemoryProposal {
  readonly action: "write" | "delete";
  readonly path: string;
  readonly description: string | null;
  readonly content: string | null;
  readonly reason: string;
}

export interface Reflection {
  readonly proposals: readonly MemoryProposal[];
  /** Suggestions that were dropped before reaching the user, such as ones holding secrets. */
  readonly dropped: readonly string[];
}

const MAX_TRANSCRIPT_CHARS = 40_000;
const MAX_MEMORY_CHARS = 20_000;
const MAX_PROPOSALS = 10;

const proposalsTool = defineTool({
  name: "propose_memory_changes",
  description:
    "Propose changes to the user's memory files. Propose nothing when nothing new was learned.",
  input: z.object({
    changes: z
      .array(
        z.object({
          action: z.enum(["write", "delete"]),
          path: z.string().describe("user/<name>.md or project/<name>.md"),
          description: z
            .string()
            .nullable()
            .describe("One line for the index; null when deleting."),
          content: z
            .string()
            .nullable()
            .describe(
              "The file's whole new body, one fact per line with source and date; null when deleting.",
            ),
          reason: z.string().describe("Why, in one short sentence the user will read."),
        }),
      )
      .max(MAX_PROPOSALS),
  }),
  run: async () => "",
});

const SYSTEM = `You review a finished conversation between a user and a coding assistant, and propose
updates to the assistant's long-term memory of the user, for the user to approve.

Propose a change only for something worth knowing in future sessions:
- a preference or habit the user stated, a correction they made, or a fact about them or the project
  that they said. Never your guesses about them, and never anything about their health, money or
  other people's private lives.
- user/ files are about the user and every project; project/ files are about this project.
- Prefer updating an existing file (write its whole new body) to creating a near duplicate.
- Remove lines the conversation showed to be wrong or out of date; delete a file that's empty.
- End every line with its source and date, like (said 2026-12-09).
- Never include passwords, keys, tokens or other secrets.
Skip anything the assistant already saved during the conversation. Call propose_memory_changes once,
with an empty list when there's nothing to add.`;

/** Asks a (small) model what the conversation taught it, and returns its suggestions. */
export async function reflect(options: {
  readonly provider: ModelProvider;
  readonly items: readonly Item[];
  readonly store: MemoryStore;
  readonly today: string;
}): Promise<Reflection> {
  const transcript = renderTranscript(options.items);
  if (transcript === "") return { proposals: [], dropped: [] };

  const turn = await options.provider.complete({
    system: SYSTEM,
    tools: [toToolSpec(proposalsTool)],
    history: [
      {
        type: "user",
        text: [
          `Today is ${options.today}.`,
          "",
          "<memory>",
          await renderMemory(options.store),
          "</memory>",
          "",
          "<conversation>",
          transcript,
          "</conversation>",
        ].join("\n"),
      },
    ],
    effort: "low",
    onText: () => {},
  });

  const proposals: MemoryProposal[] = [];
  const dropped: string[] = [];
  for (const call of turn.calls) {
    if (call.name !== proposalsTool.name) continue;
    const parsed = proposalsTool.input.safeParse(call.input);
    if (!parsed.success) {
      dropped.push(
        `The suggestions weren't in the expected shape: ${z.prettifyError(parsed.error)}`,
      );
      continue;
    }
    for (const change of parsed.data.changes) {
      const problem = checkProposal(change);
      if (problem === null) proposals.push(change);
      else dropped.push(`${change.path}: ${problem}`);
    }
  }
  return { proposals, dropped };
}

/** A one-line summary and a diff of the file's body, for the approval prompt. */
export async function describeProposal(
  store: MemoryStore,
  proposal: MemoryProposal,
): Promise<{ summary: string; preview: string }> {
  const before = (await store.exists(proposal.path))
    ? (await store.parsed(proposal.path)).body
    : "";
  if (proposal.action === "delete") {
    return {
      summary: `Forget ${proposal.path}: ${proposal.reason}`,
      preview: lineDiff(before, ""),
    };
  }
  const verb = before === "" ? "Remember" : "Update";
  return {
    summary: `${verb} ${proposal.path}: ${proposal.reason}`,
    preview: lineDiff(before, (proposal.content ?? "").trim()),
  };
}

export async function applyProposal(store: MemoryStore, proposal: MemoryProposal): Promise<void> {
  if (proposal.action === "delete") {
    await store.forget(proposal.path);
    return;
  }
  await store.write(proposal.path, proposal.description ?? "", proposal.content ?? "");
}

function checkProposal(change: MemoryProposal): string | null {
  if (change.action === "delete") return null;
  if (!change.description?.trim() || !change.content?.trim())
    return "a new file needs a description and content";
  try {
    assertNoSecrets(`${change.description}\n${change.content}`);
  } catch (error) {
    if (error instanceof MemoryError) return error.message;
    throw error;
  }
  return null;
}

function renderTranscript(items: readonly Item[]): string {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type === "user") lines.push(`USER: ${item.text}`);
    else if (item.type === "assistant") {
      if (item.text !== "") lines.push(`ASSISTANT: ${item.text}`);
      for (const call of item.calls) {
        // Memory writes matter here: the pass must not propose them again.
        const detail = call.name.startsWith("memory_") ? ` ${JSON.stringify(call.input)}` : "";
        lines.push(`(assistant used ${call.name}${detail})`);
      }
    }
  }
  const text = lines.join("\n");
  return text.length <= MAX_TRANSCRIPT_CHARS
    ? text
    : `[earlier part cut]\n${text.slice(text.length - MAX_TRANSCRIPT_CHARS)}`;
}

async function renderMemory(store: MemoryStore): Promise<string> {
  const entries = await store.list();
  if (entries.length === 0) return "(empty)";
  const parts: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const { body } = await store.parsed(entry.path);
    const part = `## ${entry.path}\ndescription: ${entry.description}\n${body}`;
    if (used + part.length > MAX_MEMORY_CHARS) {
      parts.push(`(${entries.length - parts.length} more files not shown)`);
      break;
    }
    parts.push(part);
    used += part.length;
  }
  return parts.join("\n\n");
}
