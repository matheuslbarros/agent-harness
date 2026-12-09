import { stat } from "node:fs/promises";
import { basename, matchesGlob } from "node:path";
import { z } from "zod";
import { ToolError } from "./errors.ts";
import {
  isDirectory,
  readIfText,
  readSorted,
  readTextFile,
  splitLines,
  walkFiles,
} from "./files.ts";
import { defineTool, type Tool } from "./tool.ts";
import type { Workspace } from "./workspace.ts";

const MAX_FILE_BYTES = 5_000_000;
const MAX_GREP_FILE_BYTES = 1_000_000;
const DEFAULT_READ_LINES = 2_000;
const MAX_LINE_CHARS = 2_000;
const MAX_LS_ENTRIES = 500;
const MAX_GLOB_RESULTS = 200;
const MAX_GREP_MATCHES = 100;
const MAX_GREP_LINE_CHARS = 300;

const folderPath = z
  .string()
  .nullable()
  .describe("Folder relative to the workspace root, or null for the root.");

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "Read a text file in the workspace. Lines come back numbered from 1. " +
    `Reads up to ${DEFAULT_READ_LINES} lines at a time; use offset and limit for longer files.`,
  input: z.object({
    path: z.string().min(1).describe("File path relative to the workspace root."),
    offset: z
      .int()
      .min(1)
      .nullable()
      .describe("First line to read, from 1. Null to start at the top."),
    limit: z
      .int()
      .min(1)
      .max(DEFAULT_READ_LINES)
      .nullable()
      .describe(`How many lines to read, up to ${DEFAULT_READ_LINES}. Null for the most allowed.`),
  }),
  async run(input, { workspace, files }) {
    const path = await workspace.resolve(input.path);
    const lines = splitLines(await readTextFile(path, input.path, MAX_FILE_BYTES));
    await files.markSeen(path);
    if (lines.length === 0) return `${input.path} is empty.`;

    const start = (input.offset ?? 1) - 1;
    if (start >= lines.length) {
      throw new ToolError(
        `${input.path} has ${lines.length} lines, so offset ${start + 1} is past the end.`,
      );
    }
    const end = Math.min(lines.length, start + (input.limit ?? DEFAULT_READ_LINES));
    const width = String(end).length;
    const shown = lines
      .slice(start, end)
      .map(
        (line, index) =>
          `${String(start + index + 1).padStart(width)}\t${cut(line, MAX_LINE_CHARS)}`,
      );
    if (end < lines.length) {
      shown.push(
        `[Showing lines ${start + 1}-${end} of ${lines.length}. Use offset ${end + 1} to read on.]`,
      );
    }
    return shown.join("\n");
  },
});

export const lsTool = defineTool({
  name: "ls",
  description: "List a folder in the workspace. Folders end with a slash.",
  input: z.object({ path: folderPath }),
  async run(input, { workspace }) {
    const shownAs = input.path ?? ".";
    const folder = await workspace.resolve(shownAs);
    if (!(await isDirectory(folder)))
      throw new ToolError(`${shownAs} is a file. Use read_file to read it.`);

    const entries = await readSorted(folder);
    if (entries.length === 0) return `${shownAs} is empty.`;
    const names = entries
      .slice(0, MAX_LS_ENTRIES)
      .map((entry) =>
        entry.isDirectory()
          ? `${entry.name}/`
          : entry.isSymbolicLink()
            ? `${entry.name}@`
            : entry.name,
      );
    if (entries.length > MAX_LS_ENTRIES) {
      names.push(`[${entries.length - MAX_LS_ENTRIES} more entries not shown.]`);
    }
    return names.join("\n");
  },
});

export const globTool = defineTool({
  name: "glob",
  description:
    "Find files in the workspace by name pattern, such as **/*.ts or src/**/*.test.ts. " +
    "A pattern with no slash matches file names in any folder. Skips .git, node_modules and the harness's session logs.",
  input: z.object({
    pattern: z
      .string()
      .min(1)
      .describe("Glob pattern, matched against paths relative to the search folder."),
    path: folderPath,
  }),
  async run(input, { workspace }) {
    const shownAs = input.path ?? ".";
    const folder = await searchFolder(workspace, shownAs);
    const matches: string[] = [];
    let total = 0;
    for await (const file of walkFiles(folder)) {
      const fromFolder = relativeTo(folder, file);
      if (!matchesPattern(fromFolder, input.pattern)) continue;
      total++;
      if (matches.length < MAX_GLOB_RESULTS) matches.push(workspace.display(file));
    }
    if (total === 0) return `No files match ${input.pattern} in ${shownAs}.`;
    if (total > matches.length) matches.push(`[${total - matches.length} more files not shown.]`);
    return matches.join("\n");
  },
});

export const grepTool = defineTool({
  name: "grep",
  description:
    "Search file contents in the workspace with a JavaScript regular expression. " +
    "Returns path:line: text for each matching line. Skips .git, node_modules, binary and very large files.",
  input: z.object({
    pattern: z.string().min(1).describe("JavaScript regular expression, without slashes."),
    path: folderPath,
    glob: z
      .string()
      .nullable()
      .describe("Only search files matching this glob, such as *.ts. Null for all."),
    ignore_case: z.boolean().nullable().describe("Match regardless of case. Null means false."),
  }),
  async run(input, { workspace }) {
    const regex = compile(input.pattern, input.ignore_case ?? false);
    const shownAs = input.path ?? ".";
    const folder = await searchFolder(workspace, shownAs);

    const lines: string[] = [];
    let total = 0;
    for await (const file of walkFiles(folder)) {
      if (input.glob !== null && !matchesPattern(relativeTo(folder, file), input.glob)) continue;
      if ((await stat(file)).size > MAX_GREP_FILE_BYTES) continue;
      const text = await readIfText(file);
      if (text === null) continue;

      splitLines(text).forEach((line, index) => {
        if (!regex.test(line)) return;
        total++;
        if (lines.length < MAX_GREP_MATCHES) {
          lines.push(
            `${workspace.display(file)}:${index + 1}: ${cut(line.trim(), MAX_GREP_LINE_CHARS)}`,
          );
        }
      });
    }
    if (total === 0) return `No lines match /${input.pattern}/ in ${shownAs}.`;
    if (total > lines.length)
      lines.push(`[${total - lines.length} more matching lines not shown.]`);
    return lines.join("\n");
  },
});

/** The read-only tools for milestone 4. Write and shell tools come in milestones 5 and 6. */
export function readTools(): Tool[] {
  return [readFileTool, lsTool, globTool, grepTool];
}

async function searchFolder(workspace: Workspace, shownAs: string): Promise<string> {
  const folder = await workspace.resolve(shownAs);
  if (!(await isDirectory(folder)))
    throw new ToolError(`${shownAs} is a file, not a folder to search.`);
  return folder;
}

function matchesPattern(path: string, pattern: string): boolean {
  return pattern.includes("/") ? matchesGlob(path, pattern) : matchesGlob(basename(path), pattern);
}

function relativeTo(folder: string, file: string): string {
  return file
    .slice(folder.length + 1)
    .split("\\")
    .join("/");
}

function compile(pattern: string, ignoreCase: boolean): RegExp {
  try {
    return new RegExp(pattern, ignoreCase ? "i" : "");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ToolError(`The pattern isn't a valid regular expression: ${reason}`);
  }
}

function cut(line: string, max: number): string {
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}
