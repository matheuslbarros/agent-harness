import { readFile } from "node:fs/promises";
import { z } from "zod";

/** What ~/.harness/config.json says, besides MCP servers. */
export interface UserSettings {
  /** Commands run_command runs without asking, such as "npm test". */
  readonly allowedCommands: readonly string[];
  /** Sites web_fetch reads without asking, such as "docs.python.org". */
  readonly allowedDomains: readonly string[];
  /** Load the skills that ship with the harness. Default true. */
  readonly builtInSkills: boolean;
}

const SettingsFile = z.object({
  allowedCommands: z.array(z.string().min(1)).default([]),
  allowedDomains: z.array(z.string().min(1)).default([]),
  builtInSkills: z.boolean().default(true),
});

/**
 * Reads the allow lists from your own config file. Only yours: a project's config file
 * could otherwise let any repository you open run commands without asking.
 */
export async function loadUserSettings(
  path: string,
): Promise<{ settings: UserSettings; problem: string | null }> {
  const empty = { allowedCommands: [], allowedDomains: [], builtInSkills: true };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { settings: empty, problem: null };
  }
  try {
    const parsed = SettingsFile.safeParse(JSON.parse(text));
    if (parsed.success) return { settings: parsed.data, problem: null };
    return {
      settings: empty,
      problem: `${path}: ${z.prettifyError(parsed.error).replaceAll("\n", " ")}`,
    };
  } catch (error) {
    return {
      settings: empty,
      problem: `${path}: not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}
