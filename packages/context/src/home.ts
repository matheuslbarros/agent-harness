import { homedir } from "node:os";
import { join } from "node:path";

/** Where the harness keeps your own skills and memory. HARNESS_HOME moves it, for tests or a second profile. */
export function harnessHome(): string {
  return process.env.HARNESS_HOME ?? join(homedir(), ".harness");
}

/** The folder inside a workspace where project skills, memory and sessions live. */
export function projectFolder(workspaceRoot: string): string {
  return join(workspaceRoot, ".harness");
}
