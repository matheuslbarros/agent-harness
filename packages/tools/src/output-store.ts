import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCall } from "@harness/core";
import type { Workspace } from "./workspace.ts";

/**
 * Saves long tool outputs under `<folder>/tool-results/` inside the workspace, so read_file and
 * grep can reach them. The folder gets a `.gitignore` so session files stay out of the repo.
 */
export function createOutputSaver(
  workspace: Workspace,
  folder: string,
): (call: ToolCall, output: string) => Promise<string> {
  let ready: Promise<void> | undefined;
  let count = 0;
  return async function saveOutput(call, output) {
    const results = join(folder, "tool-results");
    ready ??= (async () => {
      await mkdir(results, { recursive: true });
      await writeFile(join(folder, ".gitignore"), "*\n");
    })();
    await ready;
    count += 1;
    const name = `${String(count).padStart(3, "0")}-${call.name}-${call.id.replace(/[^A-Za-z0-9_-]/g, "")}.txt`;
    const file = join(results, name);
    await writeFile(file, output);
    return workspace.display(file);
  };
}
