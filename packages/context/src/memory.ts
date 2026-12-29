import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { stringify } from "yaml";
import { parseFrontmatter } from "./frontmatter.ts";

export type MemoryScope = "user" | "project";

export interface MemoryFolders {
  /** Things about you, shared by every project. */
  readonly user: string;
  /** Things about one project. */
  readonly project: string;
}

export interface MemoryEntry {
  readonly path: string;
  readonly description: string;
}

export type MemoryChange = { readonly kind: "saved" | "deleted"; readonly path: string };

export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryError";
  }
}

const PATH = /^(user|project)\/((?:[a-z0-9][a-z0-9_-]*\/)*[a-z0-9][a-z0-9_-]*\.md)$/;
const INDEX_FILE = "MEMORY.md";
const MAX_INDEX_CHARS = 2_000;

// Memory is loaded into every future session, so anything that looks like a credential stays out.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*\S+/i,
];

/**
 * Markdown memory in two folders, one file per subject. Each file has a `description` in its
 * frontmatter, and each folder keeps a MEMORY.md index of one line per file, rebuilt on change.
 */
export class MemoryStore {
  readonly folders: MemoryFolders;
  readonly #listeners = new Set<(change: MemoryChange) => void>();

  constructor(folders: MemoryFolders) {
    this.folders = folders;
  }

  onChange(listener: (change: MemoryChange) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async read(path: string): Promise<string> {
    const file = this.#file(path);
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) throw new MemoryError(`There is no memory file ${path}.`);
      throw error;
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      await readFile(this.#file(path));
      return true;
    } catch {
      return false;
    }
  }

  /** Creates or replaces a memory file. */
  async write(path: string, description: string, body: string): Promise<void> {
    const file = this.#file(path);
    const summary = description.trim().replaceAll("\n", " ");
    if (summary === "") throw new MemoryError("A memory file needs a one-line description.");
    assertNoSecrets(`${summary}\n${body}`);
    const text = `---\n${stringify({ description: summary }).trimEnd()}\n---\n\n${body.trim()}\n`;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
    await this.#changed({ kind: "saved", path });
  }

  /** Replaces exact text in a memory file's body, once. */
  async edit(path: string, oldText: string, newText: string): Promise<void> {
    const { description, body } = await this.parsed(path);
    const count = body.split(oldText).length - 1;
    if (count === 0)
      throw new MemoryError(`That text isn't in ${path}. Read it with memory_read first.`);
    if (count > 1)
      throw new MemoryError(
        `That text appears ${count} times in ${path}. Include more of the line.`,
      );
    await this.write(
      path,
      description,
      body.replace(oldText, () => newText),
    );
  }

  /** Removes a whole file, or with `lineText`, every line that contains that text. */
  async forget(path: string, lineText?: string): Promise<number> {
    if (lineText === undefined || lineText.trim() === "") {
      await this.read(path);
      await rm(this.#file(path));
      await this.#changed({ kind: "deleted", path });
      return 1;
    }
    const { description, body } = await this.parsed(path);
    const lines = body.split("\n");
    const kept = lines.filter((line) => !line.toLowerCase().includes(lineText.toLowerCase()));
    const removed = lines.length - kept.length;
    if (removed > 0) await this.write(path, description, kept.join("\n"));
    return removed;
  }

  async parsed(path: string): Promise<{ description: string; body: string }> {
    const { data, body } = parseFrontmatter(await this.read(path));
    const description =
      data !== null &&
      typeof data === "object" &&
      "description" in data &&
      typeof data.description === "string"
        ? data.description
        : "";
    return { description, body: body.trim() };
  }

  /** Every memory file with its description, user files first. */
  async list(): Promise<MemoryEntry[]> {
    const entries: MemoryEntry[] = [];
    for (const scope of ["user", "project"] as const) {
      for (const file of await markdownFiles(this.folders[scope])) {
        const path = `${scope}/${file}`;
        if (!PATH.test(path)) continue;
        entries.push({ path, description: (await this.parsed(path)).description });
      }
    }
    return entries;
  }

  /** Case-insensitive search over every line of every memory file. */
  async search(query: string): Promise<string[]> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) throw new MemoryError("Give at least one word to search for.");
    const hits: string[] = [];
    for (const { path } of await this.list()) {
      const lines = (await this.read(path)).split("\n");
      lines.forEach((line, index) => {
        const lower = line.toLowerCase();
        if (words.some((word) => lower.includes(word)))
          hits.push(`${path}:${index + 1}: ${line.trim()}`);
      });
    }
    return hits;
  }

  /** The index that goes into the system prompt, capped so memory can't crowd out the task. */
  async index(): Promise<string> {
    const lines = (await this.list()).map((entry) => `- ${entry.path}: ${entry.description}`);
    const text = lines.join("\n");
    if (text.length <= MAX_INDEX_CHARS) return text;
    const cut = text.slice(0, MAX_INDEX_CHARS);
    return `${cut.slice(0, cut.lastIndexOf("\n"))}\n- (more files; use memory_search to find them)`;
  }

  #file(path: string): string {
    const match = PATH.exec(path);
    if (match === null || match[2] === INDEX_FILE) {
      throw new MemoryError(
        `"${path}" isn't a memory path. Use user/<name>.md or project/<name>.md, in lowercase letters, digits, - and _.`,
      );
    }
    const scope = match[1] as MemoryScope;
    return join(this.folders[scope], match[2] as string);
  }

  async #changed(change: MemoryChange): Promise<void> {
    const scope = change.path.split("/")[0] as MemoryScope;
    const entries = (await this.list()).filter((entry) => entry.path.startsWith(`${scope}/`));
    const lines = entries.map(
      (entry) =>
        `- [${entry.path.slice(scope.length + 1)}](${entry.path.slice(scope.length + 1)}): ${entry.description}`,
    );
    await mkdir(this.folders[scope], { recursive: true });
    await writeFile(
      join(this.folders[scope], INDEX_FILE),
      `# Memory index\n\n${lines.join("\n")}\n`,
      "utf8",
    );
    for (const listener of this.#listeners) listener(change);
  }
}

/** True when the text holds something shaped like a password, key or token. */
export function looksLikeSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function assertNoSecrets(text: string): void {
  if (looksLikeSecret(text)) {
    throw new MemoryError(
      "That looks like a password, key or token. Memory never stores secrets, so nothing was saved.",
    );
  }
}

async function markdownFiles(folder: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = (await readdir(folder, { recursive: true })) as string[];
  } catch {
    return [];
  }
  return entries
    .map((entry) => entry.split(sep).join("/"))
    .filter((entry) => entry.endsWith(".md") && entry !== INDEX_FILE)
    .sort();
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
