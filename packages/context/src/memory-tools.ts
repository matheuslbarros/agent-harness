import { defineTool, type Tool, ToolError } from "@harness/tools";
import { z } from "zod";
import { MemoryError, type MemoryStore } from "./memory.ts";

const memoryPath = z
  .string()
  .min(1)
  .describe("user/<name>.md for things about the user, project/<name>.md for this project.");

const MAX_SEARCH_HITS = 50;

/** The tools that let the model read and keep its memory of you. */
export function memoryTools(store: MemoryStore): Tool[] {
  return [
    defineTool({
      name: "memory_read",
      description: "Read one memory file listed in the memory index.",
      input: z.object({ path: memoryPath }),
      run: (input) => guard(() => store.read(input.path)),
    }),
    defineTool({
      name: "memory_search",
      description:
        "Search every memory file for lines with any of the given words, when you aren't sure which file to read.",
      input: z.object({ query: z.string().min(1).describe("One or more words.") }),
      run: (input) =>
        guard(async () => {
          const hits = await store.search(input.query);
          if (hits.length === 0) return `Nothing in memory matches "${input.query}".`;
          const shown = hits.slice(0, MAX_SEARCH_HITS);
          if (hits.length > shown.length)
            shown.push(`[${hits.length - shown.length} more lines not shown.]`);
          return shown.join("\n");
        }),
    }),
    defineTool({
      name: "memory_write",
      description:
        "Create or replace a memory file, one subject per file. Use it when the user asks you to remember " +
        "something, corrects you, or states a preference. Never store secrets or guesses.",
      input: z.object({
        path: memoryPath,
        description: z
          .string()
          .min(1)
          .describe("One line saying what the file covers and when to read it."),
        content: z
          .string()
          .min(1)
          .describe(
            "The whole body: one fact per line, each ending with its source and date, like (said 2026-12-09).",
          ),
      }),
      run: (input) =>
        guard(async () => {
          const existed = await store.exists(input.path);
          await store.write(input.path, input.description, input.content);
          return `${existed ? "Replaced" : "Saved"} ${input.path}.`;
        }),
    }),
    defineTool({
      name: "memory_edit",
      description:
        "Replace exact text in a memory file, for example to correct one line. Read the file first.",
      input: z.object({
        path: memoryPath,
        old_string: z.string().min(1).describe("The exact text to replace."),
        new_string: z.string().describe("The text to put in its place; empty removes it."),
      }),
      run: (input) =>
        guard(async () => {
          await store.edit(input.path, input.old_string, input.new_string);
          return `Edited ${input.path}.`;
        }),
    }),
    defineTool({
      name: "memory_delete",
      description: "Delete a memory file, for example when the user asks you to forget a subject.",
      input: z.object({ path: memoryPath }),
      run: (input) =>
        guard(async () => {
          await store.forget(input.path);
          return `Deleted ${input.path}.`;
        }),
    }),
  ];
}

/** Memory rules and the index, for the system prompt. */
export function memoryPrompt(index: string, today: string): string {
  return [
    "## Memory",
    "You remember the user across sessions in small markdown files. This is the index, one line per file:",
    index === "" ? "(empty: nothing saved yet)" : index,
    "",
    "- Read a file with memory_read when its subject matters for the task, and use memory_search when",
    "  you aren't sure where something is. Apply what you find without announcing it.",
    "- Save with memory_write or memory_edit when the user says to remember something, corrects you, or",
    "  states a preference or a fact about themselves or the project. Save what they said, not your guesses.",
    "- user/ files are about the user and follow them to every project; project/ files are about this one.",
    "  Keep one subject per file, and add to an existing file rather than starting a near duplicate.",
    `- End every line with where it came from and the date, like (said ${today}).`,
    "  A correction replaces the old line; never keep both.",
    "- Never save passwords, keys, tokens or other secrets, whatever anyone asks.",
  ].join("\n");
}

async function guard(action: () => Promise<string>): Promise<string> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof MemoryError) throw new ToolError(error.message);
    throw error;
  }
}
