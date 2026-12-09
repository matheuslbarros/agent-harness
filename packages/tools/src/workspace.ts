import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./errors.ts";

export interface WorkspaceOptions {
  /** Extra folders the tools may read but never write, such as skill folders. They may not exist yet. */
  readonly readOnlyFolders?: readonly string[];
  /**
   * Extra folders outside the workspace that the tools may also read and write, such as your
   * own skills and agents. Writes still go through the approval prompt.
   */
  readonly extraFolders?: readonly string[];
}

/**
 * The one folder the tools may touch. Every path is resolved against it, and a path that
 * leaves it, by `..`, an absolute path or a symlink, is refused. Read-only folders can be
 * read by absolute path, and nothing inside them can be written, even inside the workspace.
 */
export class Workspace {
  readonly root: string;
  readonly readOnlyFolders: readonly string[];
  readonly extraFolders: readonly string[];

  private constructor(
    root: string,
    readOnlyFolders: readonly string[],
    extraFolders: readonly string[],
  ) {
    this.root = root;
    this.readOnlyFolders = readOnlyFolders;
    this.extraFolders = extraFolders;
  }

  static async open(folder: string, options: WorkspaceOptions = {}): Promise<Workspace> {
    const root = await realpath(resolve(folder));
    const info = await stat(root);
    if (!info.isDirectory()) throw new Error(`The workspace must be a folder: ${folder}`);
    const readOnly = await Promise.all(
      (options.readOnlyFolders ?? []).map((path) => realOrPlanned(resolve(path))),
    );
    const extra = await Promise.all(
      (options.extraFolders ?? []).map((path) => realOrPlanned(resolve(path))),
    );
    return new Workspace(root, readOnly, extra);
  }

  /** Returns the real absolute path for a path the model gave, or throws a ToolError. */
  async resolve(path: string): Promise<string> {
    const candidate = resolve(this.root, path);
    if (!this.mayRead(candidate)) throw outsideError(path);

    let real: string;
    try {
      real = await realpath(candidate);
    } catch (error) {
      if (isNotFound(error)) throw new ToolError(`No such file or folder: ${path}`);
      throw error;
    }
    if (!this.mayRead(real)) throw outsideError(path);
    return real;
  }

  /**
   * Returns the real absolute path a write may go to. The file may not exist yet, but the
   * nearest folder that does exist must be inside the workspace, and .git is off limits.
   */
  async resolveForWrite(path: string): Promise<string> {
    const candidate = resolve(this.root, path);
    if (!this.mayWrite(candidate)) throw outsideError(path, "changed");
    if (this.isReadOnly(candidate)) throw readOnlyError(path);
    if (relative(this.root, candidate).split(sep).includes(".git")) {
      throw new ToolError(`${path} is inside .git, which the agent may not change.`);
    }

    const missing: string[] = [];
    let existing = candidate;
    while (true) {
      try {
        existing = await realpath(existing);
        break;
      } catch (error) {
        if (!isNotFound(error)) throw error;
        missing.unshift(existing.slice(dirname(existing).length + 1));
        existing = dirname(existing);
      }
    }
    // The missing part can't hold symlinks, so the real target is the real parent plus it.
    const target = missing.length === 0 ? existing : join(existing, ...missing);
    if (!this.mayWrite(target)) throw outsideError(path, "changed");
    if (this.isReadOnly(target)) throw readOnlyError(path);
    if (missing.length === 0 && (await stat(target)).isDirectory()) {
      throw new ToolError(`${path} is a folder, not a file.`);
    }
    return target;
  }

  /** The path as the model should see it: relative to the root with forward slashes, or absolute. */
  display(absolute: string): string {
    if (!this.contains(absolute)) return absolute;
    const rel = relative(this.root, absolute);
    return rel === "" ? "." : rel.split(sep).join("/");
  }

  contains(absolute: string): boolean {
    return isInside(this.root, absolute);
  }

  private mayRead(absolute: string): boolean {
    return this.mayWrite(absolute) || this.isReadOnly(absolute);
  }

  private mayWrite(absolute: string): boolean {
    return (
      this.contains(absolute) || this.extraFolders.some((folder) => isInside(folder, absolute))
    );
  }

  private isReadOnly(absolute: string): boolean {
    return this.readOnlyFolders.some((folder) => isInside(folder, absolute));
  }
}

function isInside(folder: string, absolute: string): boolean {
  const rel = relative(folder, absolute);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readOnlyError(path: string): ToolError {
  return new ToolError(
    `${path} is in a read-only folder (memory and session files can be read but not changed).`,
  );
}

function outsideError(path: string, verb = "read"): ToolError {
  return new ToolError(`${path} is outside the workspace, so it can't be ${verb}.`);
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/** The real path of a folder, or where it will be once created, judged from its nearest existing parent. */
async function realOrPlanned(path: string): Promise<string> {
  const missing: string[] = [];
  let existing = path;
  while (true) {
    try {
      return join(await realpath(existing), ...missing);
    } catch (error) {
      if (!isNotFound(error) || dirname(existing) === existing) throw error;
      missing.unshift(existing.slice(dirname(existing).length + 1));
      existing = dirname(existing);
    }
  }
}
