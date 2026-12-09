import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Workspace } from "../src/workspace.ts";

/** Makes a temporary folder with the given files, opened as a workspace. */
export async function makeWorkspace(files: Record<string, string | Buffer>): Promise<{
  workspace: Workspace;
  cleanup: () => Promise<void>;
  base: string;
}> {
  const base = await mkdtemp(join(tmpdir(), "harness-tools-"));
  const root = join(base, "root");
  await mkdir(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  const workspace = await Workspace.open(root);
  return { workspace, base, cleanup: () => rm(base, { recursive: true, force: true }) };
}
