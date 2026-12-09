import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { lineDiff } from "./diff.ts";
import { ToolError } from "./errors.ts";
import { defineTool, type Tool, type ToolContext } from "./tool.ts";

interface PlannedWrite {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
}

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Create a file, or replace a whole file, in the workspace. To replace an existing file you must " +
    "read it with read_file first. Prefer edit_file for small changes. The user approves every write.",
  access: "write",
  input: z.object({
    path: z.string().min(1).describe("File path relative to the workspace root."),
    content: z.string().describe("The complete new content of the file."),
  }),
  async describe(input, context) {
    return preview(await planWrite(input.path, input.content, context), input.path);
  },
  async run(input, context) {
    const plan = await planWrite(input.path, input.content, context);
    await apply(plan, context);
    const lines = input.content === "" ? 0 : input.content.split("\n").length;
    return `${plan.before === null ? "Created" : "Replaced"} ${input.path} (${lines} lines).`;
  },
});

export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace exact text in a file you have already read with read_file. old_string must match the " +
    "file exactly, including whitespace, and appear once unless replace_all is true. " +
    "Give enough surrounding lines to make it unique. The user approves every edit.",
  access: "write",
  input: z.object({
    path: z.string().min(1).describe("File path relative to the workspace root."),
    old_string: z.string().min(1).describe("The exact text to replace."),
    new_string: z.string().describe("The text to put in its place."),
    replace_all: z.boolean().nullable().describe("Replace every match. Null means false."),
  }),
  async describe(input, context) {
    return preview(await planEdit(input, context), input.path);
  },
  async run(input, context) {
    const plan = await planEdit(input, context);
    await apply(plan, context);
    return `Edited ${input.path}.`;
  },
});

/** The tools that change files. Each one waits for the user's approval. */
export function writeTools(): Tool[] {
  return [writeFileTool, editFileTool];
}

async function planWrite(
  path: string,
  content: string,
  context: ToolContext,
): Promise<PlannedWrite> {
  const target = await context.workspace.resolveForWrite(path);
  const before = await readIfExists(target);
  if (before !== null) await assertFresh(target, path, context);
  return { path: target, before, after: content };
}

async function planEdit(
  input: { path: string; old_string: string; new_string: string; replace_all: boolean | null },
  context: ToolContext,
): Promise<PlannedWrite> {
  const target = await context.workspace.resolveForWrite(input.path);
  const before = await readIfExists(target);
  if (before === null)
    throw new ToolError(`${input.path} doesn't exist. Use write_file to create it.`);
  await assertFresh(target, input.path, context);
  if (input.old_string === input.new_string)
    throw new ToolError("old_string and new_string are the same.");

  const count = before.split(input.old_string).length - 1;
  if (count === 0)
    throw new ToolError(`old_string wasn't found in ${input.path}. Check spacing and line breaks.`);
  if (count > 1 && input.replace_all !== true) {
    throw new ToolError(
      `old_string appears ${count} times in ${input.path}. Add surrounding lines to make it unique, or set replace_all.`,
    );
  }
  const after =
    input.replace_all === true
      ? before.split(input.old_string).join(input.new_string)
      : before.replace(input.old_string, () => input.new_string);
  return { path: target, before, after };
}

async function assertFresh(target: string, shownAs: string, context: ToolContext): Promise<void> {
  const reason = await context.files.staleReason(target, shownAs);
  if (reason !== null) throw new ToolError(reason);
}

async function apply(plan: PlannedWrite, context: ToolContext): Promise<void> {
  await mkdir(dirname(plan.path), { recursive: true });
  await writeFile(plan.path, plan.after, "utf8");
  // The model knows the new content, so it may edit again without reading.
  await context.files.markSeen(plan.path);
}

function preview(plan: PlannedWrite, shownAs: string): { summary: string; preview: string } {
  const summary = plan.before === null ? `Create ${shownAs}` : `Change ${shownAs}`;
  return { summary, preview: lineDiff(plan.before ?? "", plan.after) };
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    if ((await stat(path)).isDirectory()) throw new ToolError("That path is a folder.");
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
