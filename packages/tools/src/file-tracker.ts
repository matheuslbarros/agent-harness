import { stat } from "node:fs/promises";

interface Seen {
  readonly mtimeMs: number;
  readonly size: number;
}

/**
 * Remembers which files the model has read in this session and how they looked then,
 * so an edit can't overwrite a file the model never saw or that changed since.
 */
export class FileTracker {
  readonly #seen = new Map<string, Seen>();

  async markSeen(path: string): Promise<void> {
    const info = await stat(path);
    this.#seen.set(path, { mtimeMs: info.mtimeMs, size: info.size });
  }

  /** Returns why the file can't be changed yet, or null when it can. */
  async staleReason(path: string, shownAs: string): Promise<string | null> {
    const seen = this.#seen.get(path);
    if (seen === undefined) return `Read ${shownAs} with read_file before changing it.`;
    const info = await stat(path);
    if (info.mtimeMs !== seen.mtimeMs || info.size !== seen.size) {
      return `${shownAs} changed since you last read it. Read it again before changing it.`;
    }
    return null;
  }
}
