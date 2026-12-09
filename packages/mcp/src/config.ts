import { readFile } from "node:fs/promises";
import { z } from "zod";

export type ConfigSource = "user" | "project";

export interface McpServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The folder the server starts in; the workspace when left out. */
  readonly cwd?: string;
  /** Which config file named it. Project servers are only started after you say yes. */
  readonly source: ConfigSource;
}

const ServerEntry = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  disabled: z.boolean().default(false),
});

const ConfigFile = z.object({
  mcpServers: z
    .record(z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, "use letters, digits, _ and -"), ServerEntry)
    .default({}),
});

export interface LoadedServers {
  readonly servers: readonly McpServerConfig[];
  readonly problems: readonly string[];
}

/**
 * Reads `mcpServers` from each config file that exists, in order; a later file's server
 * with the same name replaces an earlier one, and `"disabled": true` switches one off.
 */
export async function loadMcpConfig(
  files: readonly { readonly path: string; readonly source: ConfigSource }[],
): Promise<LoadedServers> {
  const byName = new Map<string, McpServerConfig>();
  const problems: string[] = [];
  for (const { path, source } of files) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      problems.push(
        `${path}: not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }
    const parsed = ConfigFile.safeParse(json);
    if (!parsed.success) {
      problems.push(`${path}: ${z.prettifyError(parsed.error).replaceAll("\n", " ")}`);
      continue;
    }
    for (const [name, entry] of Object.entries(parsed.data.mcpServers)) {
      if (entry.disabled) {
        byName.delete(name);
        continue;
      }
      byName.set(name, {
        name,
        command: entry.command,
        args: entry.args,
        env: entry.env,
        ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
        source,
      });
    }
  }
  return { servers: [...byName.values()], problems };
}
