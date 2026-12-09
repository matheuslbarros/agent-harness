import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./errors.ts";

/**
 * The one folder the tools may touch. Every path is resolved against it, and a path that
 * leaves it, by `..`, an absolute path or a symlink, is refused.
 */
export class Workspace {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static async open(folder: string): Promise<Workspace> {
    const root = await realpath(resolve(folder));
    const info = await stat(root);
    if (!info.isDirectory()) throw new Error(`The workspace must be a folder: ${folder}`);
    return new Workspace(root);
  }

  /** Returns the real absolute path for a path the model gave, or throws a ToolError. */
  async resolve(path: string): Promise<string> {
    const candidate = resolve(this.root, path);
    if (!this.contains(candidate)) throw outsideError(path);

    let real: string;
    try {
      real = await realpath(candidate);
    } catch (error) {
      if (isNotFound(error)) throw new ToolError(`No such file or folder: ${path}`);
      throw error;
    }
    if (!this.contains(real)) throw outsideError(path);
    return real;
  }

  /**
   * Returns the real absolute path a write may go to. The file may not exist yet, but the
   * nearest folder that does exist must be inside the workspace, and .git is off limits.
   */
  async resolveForWrite(path: string): Promise<string> {
    const candidate = resolve(this.root, path);
    if (!this.contains(candidate)) throw outsideError(path, "changed");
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
    if (!this.contains(existing)) throw outsideError(path, "changed");
    const target = missing.length === 0 ? existing : join(existing, ...missing);
    if (missing.length === 0 && (await stat(target)).isDirectory()) {
      throw new ToolError(`${path} is a folder, not a file.`);
    }
    return target;
  }

  /** The path as the model should see it: relative to the root, with forward slashes. */
  display(absolute: string): string {
    const rel = relative(this.root, absolute);
    return rel === "" ? "." : rel.split(sep).join("/");
  }

  contains(absolute: string): boolean {
    const rel = relative(this.root, absolute);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }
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
