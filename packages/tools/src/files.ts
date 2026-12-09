import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { ToolError } from "./errors.ts";

/** Folders that glob and grep skip. `ls` still shows them when asked. */
export const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([".git", "node_modules"]);

const BINARY_SNIFF_BYTES = 8_000;

/**
 * Yields every regular file under a folder, in sorted order. Symlinks are skipped, so a
 * link can't lead the search outside the workspace. The harness's own session logs under
 * .harness/sessions are skipped too, unless the walk starts inside them.
 */
export async function* walkFiles(folder: string): AsyncGenerator<string> {
  const entries = await readSorted(folder);
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (
      entry.isDirectory() &&
      !SKIPPED_FOLDERS.has(entry.name) &&
      !isSessionsFolder(folder, entry)
    ) {
      yield* walkFiles(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

function isSessionsFolder(parent: string, entry: Dirent): boolean {
  return entry.name === "sessions" && basename(parent) === ".harness";
}

export async function readSorted(folder: string): Promise<Dirent[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path)).isDirectory();
}

/** Reads a text file, refusing binary files and files over the size limit. */
export async function readTextFile(
  path: string,
  shownAs: string,
  maxBytes: number,
): Promise<string> {
  const info = await stat(path);
  if (info.isDirectory()) throw new ToolError(`${shownAs} is a folder. Use ls to list it.`);
  if (info.size > maxBytes) {
    throw new ToolError(`${shownAs} is ${info.size} bytes, over the ${maxBytes} byte limit.`);
  }
  const text = await readIfText(path);
  if (text === null)
    throw new ToolError(`${shownAs} looks like a binary file, so it can't be shown as text.`);
  return text;
}

/** Returns the file's text, or null when its first bytes hold a NUL, the usual sign of binary. */
export async function readIfText(path: string): Promise<string | null> {
  const handle = await open(path, "r");
  try {
    const buffer = await handle.readFile();
    const sniff = buffer.subarray(0, BINARY_SNIFF_BYTES);
    return sniff.includes(0) ? null : buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
