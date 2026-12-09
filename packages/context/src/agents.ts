import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SubagentDefinition } from "@harness/tools";
import { z } from "zod";
import { parseFrontmatter } from "./frontmatter.ts";

export interface LoadedAgents {
  readonly agents: readonly SubagentDefinition[];
  readonly problems: readonly string[];
}

const READ_TOOLS = [
  "read_file",
  "ls",
  "glob",
  "grep",
  "memory_read",
  "memory_search",
  "load_skill",
  "web_search",
  "web_fetch",
];

/** The two helpers every session has. A markdown agent with the same name replaces one. */
export const BUILT_IN_AGENTS: readonly SubagentDefinition[] = [
  {
    name: "researcher",
    description:
      "Finds and reads files or web pages to answer a question, without changing anything. " +
      "Good for 'where is X handled', 'how does Y work', surveying many files or researching online.",
    systemPrompt: [
      "You are a research helper. Answer the question you're given by reading the workspace with",
      "read_file, ls, glob and grep, and the web with web_search and web_fetch when they help.",
      "You can't change files or run commands.",
      "Your final message is all the caller sees: give the answer first, then the file paths and",
      "line numbers it rests on. Keep it short, and say what you couldn't find.",
    ].join("\n"),
    tools: READ_TOOLS,
    effort: "low",
  },
  {
    name: "general",
    description:
      "Does a self-contained task that may change files or run commands, such as a focused " +
      "refactor or adding tests to one module and running them. The user still approves every change.",
    systemPrompt: [
      "You are a helper agent doing one self-contained task. Read files before changing them, keep",
      "changes small, and stop when the task is done. The user approves every change and may say",
      "no; if they do, don't retry it.",
      "Your final message is all the caller sees: say what you changed, file by file, and anything",
      "left undone.",
    ].join("\n"),
    tools: [...READ_TOOLS, "write_file", "edit_file", "run_command"],
    effort: "low",
  },
];

const AgentFrontmatter = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "use lowercase letters, digits and hyphens"),
  description: z.string().min(1).max(1024),
  tools: z.array(z.string()).optional(),
  effort: z.enum(["low", "medium", "high"]).optional(),
  model: z.string().optional(),
});

/**
 * Built-in agents, then `<folder>/<name>.md` files in each folder (later folders win).
 * The frontmatter sets name, description, tools, effort and model; the body is the prompt.
 */
export async function loadAgents(folders: readonly string[]): Promise<LoadedAgents> {
  const byName = new Map(BUILT_IN_AGENTS.map((agent) => [agent.name, agent]));
  const problems: string[] = [];
  for (const folder of folders) {
    for (const entry of await markdownFiles(folder)) {
      const file = join(folder, entry);
      let parsed: { data: unknown; body: string };
      try {
        parsed = parseFrontmatter(await readFile(file, "utf8"));
      } catch (error) {
        problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const checked = AgentFrontmatter.safeParse(parsed.data);
      if (!checked.success) {
        problems.push(`${file}: ${z.prettifyError(checked.error).replaceAll("\n", " ")}`);
        continue;
      }
      if (`${checked.data.name}.md` !== entry) {
        problems.push(`${file}: the name "${checked.data.name}" must match the file name`);
        continue;
      }
      if (parsed.body.trim() === "") {
        problems.push(`${file}: the body (the agent's instructions) is empty`);
        continue;
      }
      const { name, description, tools, effort, model } = checked.data;
      byName.set(name, {
        name,
        description,
        systemPrompt: parsed.body.trim(),
        tools: tools ?? READ_TOOLS,
        effort: effort ?? "low",
        ...(model === undefined ? {} : { model }),
      });
    }
  }
  return { agents: [...byName.values()], problems };
}

async function markdownFiles(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
