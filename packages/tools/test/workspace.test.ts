import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolError } from "../src/errors.ts";
import { makeWorkspace } from "./helpers.ts";

describe("Workspace", () => {
  let cleanup: () => Promise<void> = async () => {};
  afterEach(() => cleanup());

  it("resolves paths inside the root and shows them relative to it", async () => {
    const made = await makeWorkspace({ "src/a.ts": "x" });
    cleanup = made.cleanup;
    const real = await made.workspace.resolve("src/a.ts");
    expect(made.workspace.display(real)).toBe("src/a.ts");
    expect(made.workspace.display(await made.workspace.resolve("."))).toBe(".");
  });

  it.each(["../secret.txt", "/etc/passwd", "src/../../secret.txt"])("refuses %s", async (path) => {
    const made = await makeWorkspace({ "src/a.ts": "x" });
    cleanup = made.cleanup;
    await writeFile(join(made.base, "secret.txt"), "no");
    await expect(made.workspace.resolve(path)).rejects.toThrow(/outside the workspace/);
  });

  it("refuses a symlink that points outside", async () => {
    const made = await makeWorkspace({});
    cleanup = made.cleanup;
    await mkdir(join(made.base, "outside"));
    await writeFile(join(made.base, "outside", "secret.txt"), "no");
    await symlink(join(made.base, "outside"), join(made.workspace.root, "link"));
    await expect(made.workspace.resolve("link/secret.txt")).rejects.toThrow(
      /outside the workspace/,
    );
  });

  it("reports a missing path as a tool error", async () => {
    const made = await makeWorkspace({});
    cleanup = made.cleanup;
    await expect(made.workspace.resolve("nope.txt")).rejects.toBeInstanceOf(ToolError);
  });
});
